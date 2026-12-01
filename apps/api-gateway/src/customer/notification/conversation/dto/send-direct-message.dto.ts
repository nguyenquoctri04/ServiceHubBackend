import {
    ArrayMaxSize,
    IsArray,
    IsOptional,
    IsString,
    IsUUID,
    Length,
    ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { ChatAttachmentDto } from "./chat-attachment.dto";

export class SendDirectMessageDto {
    @IsUUID()
    providerId!: string;

    @IsOptional()
    @IsString()
    @Length(1, 5000)
    body?: string;

    @IsOptional()
    @IsArray()
    @ArrayMaxSize(20)
    @ValidateNested({ each: true })
    @Type(() => ChatAttachmentDto)
    attachments?: ChatAttachmentDto[];
}
