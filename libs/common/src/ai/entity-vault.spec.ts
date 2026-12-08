import {
  createEntityVault,
  hydrateObjectWithVault,
  hydrateTextWithVault,
  preSeedEntityVault,
  scrubPiiPermanently,
  tokenizeAndPseudonymizeWithVault,
  tokenizePiiWithVault,
} from './entity-vault.util';

describe('EntityVault Utility', () => {
  it('pre-seeds Vietnamese proper names and tokenizes both accented and unaccented mentions', () => {
    const vault = createEntityVault();
    preSeedEntityVault(vault, [
      { prefix: 'TENANT', realName: 'Nguyễn Văn An' },
      { prefix: 'PROVIDER', realName: 'Công ty Nhà Trọ Minh Anh' },
    ]);

    const rawText =
      'Anh Nguyễn Văn An (nguyen van an) chuyển khoản cho Công ty Nhà Trọ Minh Anh. SĐT: 0912345678, số khác 0987654321, CCCD: 079095001234, STK: 190012345678.';
    const tokenized = tokenizeAndPseudonymizeWithVault(rawText, vault);

    expect(tokenized).toContain('[[TENANT_1]]');
    expect(tokenized).not.toContain('Nguyễn Văn An');
    expect(tokenized).not.toContain('nguyen van an');
    expect(tokenized).toContain('[[PROVIDER_1]]');
    expect(tokenized).not.toContain('Công ty Nhà Trọ Minh Anh');
    expect(tokenized).toContain('[[PHONE_1]]');
    expect(tokenized).toContain('[[PHONE_2]]');
    expect(tokenized).toContain('[[CCCD_1]]');
    expect(tokenized).toContain('[[BANK_1]]');

    const hydrated = hydrateTextWithVault(tokenized, vault);
    expect(hydrated).toContain('Nguyễn Văn An');
    expect(hydrated).toContain('0912345678');
    expect(hydrated).toContain('0987654321');
    expect(hydrated).toContain('079095001234');
  });

  it('hydrates nested JSON objects recursively', () => {
    const vault = createEntityVault();
    preSeedEntityVault(vault, [{ prefix: 'TENANT', realName: 'Trần Thị Bích' }]);
    const msg = tokenizeAndPseudonymizeWithVault(
      'Chị Trần Thị Bích liên hệ 0901234567',
      vault,
    );

    const obj = {
      timeline: [{ event: msg }],
      note: 'Email: bichtran@example.com',
    };
    const tokObj = {
      timeline: [{ event: msg }],
      note: tokenizePiiWithVault(obj.note, vault),
    };
    expect(tokObj.note).toContain('[[EMAIL_1]]');

    const restored = hydrateObjectWithVault(tokObj, vault);
    expect(restored.timeline[0].event).toContain('Trần Thị Bích');
    expect(restored.timeline[0].event).toContain('0901234567');
    expect(restored.note).toBe('Email: bichtran@example.com');
  });

  it('permanently scrubs PII and party names into [BÊN A] / [BÊN B] for FEW_SHOT_DISPUTE', () => {
    const scrubbed = scrubPiiPermanently(
      'Bên Công ty Ánh Dương yêu cầu Nguyễn Minh Khôi gọi 0912345678, CCCD 079200001122, STK: 1029384756.',
      {
        partyAName: 'Công ty Ánh Dương',
        partyBName: 'Nguyễn Minh Khôi',
      },
    );

    expect(scrubbed).toContain('[BÊN A]');
    expect(scrubbed).toContain('[BÊN B]');
    expect(scrubbed).toContain('[ĐÃ ẨN SĐT]');
    expect(scrubbed).toContain('[ĐÃ ẨN CCCD]');
    expect(scrubbed).toContain('[ĐÃ ẨN STK]');
    expect(scrubbed).not.toContain('Công ty Ánh Dương');
    expect(scrubbed).not.toContain('Nguyễn Minh Khôi');
    expect(scrubbed).not.toContain('0912345678');
    expect(scrubbed).not.toContain('079200001122');
  });

  it('masks spaced/dashed VN phones and bank-adjacent accounts while preserving currency amounts', () => {
    const vault = createEntityVault();
    const rawText =
      'Khách hàng gọi 0903 123 456 hoặc 028-3822-1234, số CCCD 079095012345, chuyển khoản 190012345678 tại Vietcombank với số tiền 100000000 VNĐ (phạt 15000000 đồng).';

    const masked = tokenizePiiWithVault(rawText, vault);

    expect(masked).toContain('[[PHONE_1]]');
    expect(masked).toContain('[[PHONE_2]]');
    expect(masked).toContain('[[CCCD_1]]');
    expect(masked).toContain('[[BANK_1]]');
    expect(masked).toContain('100000000 VNĐ');
    expect(masked).toContain('15000000 đồng');
    expect(masked).not.toContain('0903 123 456');
    expect(masked).not.toContain('028-3822-1234');
    expect(masked).not.toContain('079095012345');
    expect(masked).not.toContain('190012345678');
  });
});
