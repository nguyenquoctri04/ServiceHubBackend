import { IsBoolean, IsDateString, IsInt, IsString, Matches, Min } from "class-validator";

export class CreateServiceBookingDto {
    @IsString()
    providerId: string;

    @IsString()
    servicePriceId: string;

    @IsInt()
    @Min(1)
    quantity: number;

    @IsBoolean()
    requireSignature: boolean;

    @IsDateString({ strict: true })
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    startDate: string;

    @IsDateString({ strict: true })
    @Matches(/^\d{4}-\d{2}-\d{2}$/)
    endDate: string;
}
