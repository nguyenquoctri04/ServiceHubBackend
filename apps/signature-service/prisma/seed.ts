import { PrismaClient, GnupgKeyStatus } from '@prisma/client-signature';
import * as crypto from 'crypto';

const prisma = new PrismaClient();
const now = new Date();

// Cross-service UUID generators (Đồng bộ chuẩn 100% với identity & contract)
const userId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const contractFileId = (n: number) => `73000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const gnupgKeyId = (n: number) => `75500000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const contractSignatureId = (n: number) => `75600000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const sha256 = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');

async function main() {
  console.log('--> Đang seed Signature Service...');

  await prisma.contractSignature.deleteMany();
  await prisma.gnupgKey.deleteMany();

  const keyInserts: any[] = [];
  let keyCounter = 1;

  // Map lưu key ACTIVE chính theo identityId để gắn chữ ký số vào hợp đồng
  const activeKeyByIdentity = new Map<string, string>();

  const buildKeyRecord = (
    idx: number,
    identId: string,
    label: string,
    status: GnupgKeyStatus = GnupgKeyStatus.ACTIVE,
    expiresAt: Date = new Date(now.getFullYear() + 3, now.getMonth(), 1),
  ) => {
    const id = gnupgKeyId(idx);
    const fp = sha256(`GPG-FINGERPRINT-${identId}-${label}-${idx}`).slice(0, 40).toUpperCase();
    const kid = fp.slice(-16);
    if (status === GnupgKeyStatus.ACTIVE && !activeKeyByIdentity.has(identId)) {
      activeKeyByIdentity.set(identId, id);
    }
    return {
      id,
      identityId: identId,
      keyId: kid,
      fingerprint: fp,
      publicKey: `-----BEGIN PGP PUBLIC KEY BLOCK-----\nVersion: ServiceHub-Seed\n\nmQINBGP/${kid}/${label}\n-----END PGP PUBLIC KEY BLOCK-----`,
      encryptedPrivateKey: sha256(`ENC-PRIV-${fp}`),
      encryptionSalt: crypto.createHash('md5').update(`SALT-${idx}`).digest('hex'),
      encryptionIv: crypto.createHash('md5').update(`IV-${idx}`).digest('hex').slice(0, 24),
      encryptionAuthTag: crypto.createHash('md5').update(`TAG-${idx}`).digest('hex'),
      encryptionVersion: 1,
      algorithm: 'RSA-4096',
      status,
      createdAt: new Date(now.getTime() - 90 * 86400000),
      expiresAt,
      updatedAt: now,
    };
  };

  // 1. Admins (userId 1..2)
  for (let a = 1; a <= 2; a++) {
    keyInserts.push(buildKeyRecord(keyCounter++, userId(a), `ADMIN_${a}`));
  }

  // 2. Customers (userId 101..161)
  for (let c = 101; c <= 161; c++) {
    keyInserts.push(buildKeyRecord(keyCounter++, userId(c), `CUST_${c}`));
  }

  // 3. Providers (userId 201..225)
  for (let p = 201; p <= 225; p++) {
    keyInserts.push(buildKeyRecord(keyCounter++, userId(p), `PROV_${p}`));
  }

  // 4. Edge cases: 1 REVOKED key & 1 EXPIRED key để kiểm thử key rotation / từ chối ký bằng key không hợp lệ
  keyInserts.push(
    buildKeyRecord(
      keyCounter++,
      userId(101),
      'CUST_101_REVOKED',
      GnupgKeyStatus.REVOKED,
      new Date(now.getFullYear() + 1, 0, 1),
    ),
  );
  keyInserts.push(
    buildKeyRecord(
      keyCounter++,
      userId(201),
      'PROV_201_EXPIRED',
      GnupgKeyStatus.EXPIRED,
      new Date(now.getTime() - 30 * 86400000),
    ),
  );

  await prisma.gnupgKey.createMany({ data: keyInserts, skipDuplicates: true });

  // 5. ContractSignatures cho các ContractFile test (73000000-...0170..0182 khớp contract-service)
  const signatureInserts: any[] = [];
  let sigCounter = 1;

  // Các hợp đồng ký hoàn tất (2 chữ ký: Provider + Customer)
  const dualSignedFileMappings = [
    { fileNum: 174, providerIdent: userId(201), customerIdent: userId(104) }, // TRIG_EXPIRY_NOTICE_30D
    { fileNum: 175, providerIdent: userId(201), customerIdent: userId(105) }, // TRIG_EXPIRY_NOTICE_7D
    { fileNum: 176, providerIdent: userId(202), customerIdent: userId(106) }, // TRIG_CONTRACT_EXPIRE
    { fileNum: 177, providerIdent: userId(202), customerIdent: userId(107) }, // TRIG_DEPOSIT_REFUND_DUE
    { fileNum: 178, providerIdent: userId(203), customerIdent: userId(108) }, // TRIG_POST_EXPIRY_GRACE
    { fileNum: 179, providerIdent: userId(203), customerIdent: userId(161) }, // TRIG_PII_RETENTION_PURGE
    { fileNum: 180, providerIdent: userId(204), customerIdent: userId(109) }, // PII blocked by LegalHold
    { fileNum: 181, providerIdent: userId(201), customerIdent: userId(110) }, // Tampered + Frozen (Admin unlock)
    { fileNum: 182, providerIdent: userId(201), customerIdent: userId(111) }, // Tampered ready for daily scan
    { fileNum: 216, providerIdent: userId(201), customerIdent: userId(113) }, // HD-REN-NEW-WAIT-216 (Provider 1)
    { fileNum: 226, providerIdent: userId(201), customerIdent: userId(110) }, // HD-DV-REN-NEW-WAIT-226 (Provider 26)
  ];

  for (const m of dualSignedFileMappings) {
    const provKeyId = activeKeyByIdentity.get(m.providerIdent)!;
    const custKeyId = activeKeyByIdentity.get(m.customerIdent)!;
    const cfId = contractFileId(m.fileNum);

    signatureInserts.push({
      id: contractSignatureId(sigCounter++),
      contractFileId: cfId,
      gnupgKeyId: provKeyId,
      signatureFile: `-----BEGIN PGP SIGNATURE-----\nSERVICEHUB-SIG-PROV-${m.fileNum}\n-----END PGP SIGNATURE-----`,
      signatureHash: sha256(`SIG-PROV-${cfId}-${provKeyId}`),
      signedAt: new Date(now.getTime() - 10 * 86400000),
      createdAt: now,
    });

    signatureInserts.push({
      id: contractSignatureId(sigCounter++),
      contractFileId: cfId,
      gnupgKeyId: custKeyId,
      signatureFile: `-----BEGIN PGP SIGNATURE-----\nSERVICEHUB-SIG-CUST-${m.fileNum}\n-----END PGP SIGNATURE-----`,
      signatureHash: sha256(`SIG-CUST-${cfId}-${custKeyId}`),
      signedAt: new Date(now.getTime() - 9 * 86400000),
      createdAt: now,
    });
  }

  // Hợp đồng PENDING_SIGNATURE mới có chữ ký của Provider, đang chờ Customer ký (triggers TRIG_SIGN_EXPIRY & renewal WAIT/SIGN)
  for (const pendingFileNum of [170, 171, 214]) {
    const provKeyId = activeKeyByIdentity.get(userId(201))!;
    const cfId = contractFileId(pendingFileNum);
    signatureInserts.push({
      id: contractSignatureId(sigCounter++),
      contractFileId: cfId,
      gnupgKeyId: provKeyId,
      signatureFile: `-----BEGIN PGP SIGNATURE-----\nSERVICEHUB-SIG-PROV-PENDING-${pendingFileNum}\n-----END PGP SIGNATURE-----`,
      signatureHash: sha256(`SIG-PROV-PENDING-${cfId}-${provKeyId}`),
      signedAt: new Date(now.getTime() - 3 * 86400000),
      createdAt: now,
    });
  }

  await prisma.contractSignature.createMany({ data: signatureInserts, skipDuplicates: true });

  console.log(`✅ Seed Signature Service thành công:`);
  console.log(`   - ${keyInserts.length} Khóa PGP (${activeKeyByIdentity.size} ACTIVE + 1 REVOKED + 1 EXPIRED).`);
  console.log(`   - ${signatureInserts.length} Chữ ký số ContractSignature khớp ContractFile trong Contract Service.`);
}

main()
  .catch((e) => {
    console.error('❌ Lỗi seed Signature Service:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
