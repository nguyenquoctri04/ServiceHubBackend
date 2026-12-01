import { IsIn, IsString, IsUrl } from "class-validator";

export class ChatAttachmentDto {
    @IsIn(["IMAGE", "VIDEO"])
    type!: "IMAGE" | "VIDEO";

    @IsString()
    @IsUrl({ require_protocol: true })
    url!: string;
}
