import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiProblems } from '../common/api-docs';
import { CurrentPrincipal, Roles } from '../security/decorators';
import type { Principal } from '../security/principal';
import {
  CreateTemplateDto,
  ListTemplatesQuery,
  TemplateDto,
  TemplatePageDto,
  UpdateTemplateDto,
} from './dto';
import { TemplatesService } from './templates.service';

@ApiTags('Templates')
@ApiProblems(400, 401, 403)
@Controller({ path: 'templates', version: '1' })
export class TemplatesController {
  constructor(private readonly service: TemplatesService) {}

  @Post()
  @Roles('template_admin')
  @ApiProblems(409)
  @ApiOperation({ summary: 'Create a template' })
  @ApiCreatedResponse({ type: TemplateDto })
  create(@CurrentPrincipal() p: Principal, @Body() dto: CreateTemplateDto): Promise<TemplateDto> {
    return this.service.create(p.tenantId, dto);
  }

  @Get()
  @Roles('viewer')
  @ApiOperation({ summary: 'List templates' })
  @ApiOkResponse({ type: TemplatePageDto })
  list(@CurrentPrincipal() p: Principal, @Query() query: ListTemplatesQuery): Promise<TemplatePageDto> {
    return this.service.list(p.tenantId, query);
  }

  @Put(':id')
  @Roles('template_admin')
  @ApiProblems(404, 409)
  @ApiOperation({ summary: 'Replace the content of a template, creating a new version' })
  @ApiOkResponse({ type: TemplateDto })
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTemplateDto,
  ): Promise<TemplateDto> {
    return this.service.update(p.tenantId, id, dto);
  }
}
