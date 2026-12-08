import { Type } from "class-transformer";
import { IsInt, IsString, Matches, Min } from "class-validator";

export class UpdateCustomerBankAccountDto {
    @Type(() => Number)
    @IsInt()
    @Min(1)
    bankId: number;

    @IsString()
    @Matches(/^\d{6,19}$/, {
        message: "Số tài khoản phải gồm từ 6 đến 20 chữ số.",
    })
    numberCard: string;
}
