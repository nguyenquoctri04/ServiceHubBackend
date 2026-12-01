import { IsIn, IsOptional, IsString } from "class-validator";

export class CustomerViolationReportsQueryDto {
    @IsOptional()
    @IsString()
    @IsIn(["ALL", "REPORTED_BY_ME", "REPORTED_AGAINST_ME"])
    view?: "ALL" | "REPORTED_BY_ME" | "REPORTED_AGAINST_ME";

    @IsOptional()
    @IsString()
    @IsIn(["ALL", "REPORTED", "REJECTED", "RESOLVED", "CANCELLED"])
    status?: "ALL" | "REPORTED" | "REJECTED" | "RESOLVED" | "CANCELLED";
}
