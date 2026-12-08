import { Type } from "class-transformer";
import { IsInt, IsString, IsUUID, Matches, Min } from "class-validator";

export class LookupCustomerBankAccountDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    bankId: number;

    @IsString()
    @Matches(/^\d{6,19}$/, {
        message: "Số tài khoản phải gồm từ 6 đến 19 chữ số để tra cứu.",
    })
    numberCard: string;

    @IsUUID()
    requestId: string;
}
