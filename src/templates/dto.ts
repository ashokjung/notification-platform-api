import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Channel, type Template } from '@prisma/client';
import { IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { PageQuery } from '../common/pagination';
import { variablesOf } from './render';

class TemplateContentDto {
  @ApiPropertyOptional({ maxLength: 300, example: 'Your order {{orderId}}' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  subject?: string;

  @ApiProperty({ maxLength: 100_000, example: '<p>Hello {{name}}</p>' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100_000)
  body!: string;
}

export class CreateTemplateDto extends TemplateContentDto {
  @ApiProperty({ example: 'order-shipped' })
  @Matches(/^[a-z0-9][a-z0-9-]{1,118}$/, {
    message: 'name must be lowercase letters, digits and hyphens',
  })
  name!: string;

  @ApiProperty({ enum: Channel })
  @IsEnum(Channel)
  channel!: Channel;
}

export class UpdateTemplateDto extends TemplateContentDto {
  @ApiProperty({ description: 'The version you read. The update fails if someone changed it since.' })
  @IsInt()
  @Min(1)
  version!: number;
}

export class ListTemplatesQuery extends PageQuery {
  @ApiPropertyOptional({ enum: Channel })
  @IsOptional()
  @IsEnum(Channel)
  channel?: Channel;
}

export class TemplateDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: Channel }) channel!: Channel;
  @ApiProperty({ nullable: true, type: String }) subject!: string | null;
  @ApiProperty() body!: string;
  @ApiProperty({ type: [String], description: 'Placeholders that every request must supply.' })
  variables!: string[];
  @ApiProperty() version!: number;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;

  static from(t: Template): TemplateDto {
    return {
      id: t.id,
      name: t.name,
      channel: t.channel,
      subject: t.subject,
      body: t.body,
      variables: variablesOf(t.subject, t.body),
      version: t.version,
      updatedAt: t.updatedAt.toISOString(),
    };
  }
}

export class TemplatePageDto {
  @ApiProperty({ type: [TemplateDto] }) items!: TemplateDto[];
  @ApiProperty({ nullable: true, type: String }) nextCursor!: string | null;
}
