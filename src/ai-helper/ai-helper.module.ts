import { BadRequestException, Body, Controller, Delete, Get, Module, Param, ParseIntPipe, Patch, Post, Put, Query, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { AuthModule } from '../auth/auth.module';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ManagerOnly } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SuperAdminAuditInterceptor } from '../platform/audit.interceptor';
import { SuperAdminGuard } from '../platform/super-admin.guard';
import { AiHelperService } from './ai-helper.service';

/** AI Helper page: teach the bot, ask about the business, summaries, WhatsApp link, credits. Owner + supervisors. */
@Controller('ai-helper')
@ApiTags('AI Helper')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ManagerOnly()
export class AiHelperController {
  constructor(private readonly helper: AiHelperService) {}

  @Get()
  status(@CurrentUser() user: AuthenticatedUser) { return this.helper.status(user); }

  @Get('messages')
  messages(@CurrentUser() user: AuthenticatedUser, @Query('before') before?: string) {
    return this.helper.messages(user, Number(before) > 0 ? Number(before) : undefined);
  }

  /** A message: text and / or a file (voice note, photo, PDF, Word, text – 20 MB). */
  @Post('messages')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  send(@CurrentUser() user: AuthenticatedUser, @Body() body: { text?: string }, @UploadedFile() file?: { buffer: Buffer; originalname?: string; mimetype?: string }) {
    return this.helper.sendFromWeb(user, body?.text ?? '', file ?? null);
  }

  @Post('proposals/:id/confirm')
  confirm(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.decideFromWeb(user, id, 'confirm'); }

  @Post('proposals/:id/cancel')
  cancel(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.decideFromWeb(user, id, 'cancel'); }

  @Post('link-code')
  linkCode(@CurrentUser() user: AuthenticatedUser) { return this.helper.linkCode(user); }

  @Patch('phones/:id')
  setPhone(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: { get_summary?: boolean }) { return this.helper.setPhone(user, id, body ?? {}); }

  @Delete('phones/:id')
  removePhone(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.removePhone(user, id); }

  @Put('summary-mode')
  summaryMode(@CurrentUser() user: AuthenticatedUser, @Body() body: { mode?: string }) { return this.helper.setSummaryMode(user, String(body?.mode ?? '')); }

  @Get('summaries')
  summaries(@CurrentUser() user: AuthenticatedUser) { return this.helper.summaries(user); }

  @Post('summaries')
  summaryNow(@CurrentUser() user: AuthenticatedUser, @Body() body: { from?: string; to?: string; send?: boolean }) { return this.helper.summaryNow(user, body ?? {}); }

  @Get('credits/history')
  history(@CurrentUser() user: AuthenticatedUser) { return this.helper.history(user); }

  /** Custom reports: the list (saved first), a run as Excel / PDF / CSV, run again, save / schedule, delete. */
  @Get('reports')
  reports(@CurrentUser() user: AuthenticatedUser) { return this.helper.reports(user); }

  @Get('reports/runs/:id')
  run(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.reportView(Number(user.company_id), id); }

  @Get('reports/runs/:id/file')
  async file(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Query('format') format?: string) {
    const kind = format === 'pdf' || format === 'csv' ? format : format === 'excel' || !format ? 'excel' : null;
    if (!kind) throw new BadRequestException('format: excel, pdf or csv');
    const file = await this.helper.reportFile(Number(user.company_id), id, kind);
    return new StreamableFile(file.buffer, { type: file.mime, disposition: `attachment; filename="${encodeURIComponent(file.fileName)}"` });
  }

  @Post('reports/:id/run')
  rerun(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.rerunReport(user, id); }

  @Patch('reports/:id')
  updateReport(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: { saved?: boolean; schedule?: string; title?: string; format?: string }) {
    return this.helper.updateReport(user, id, body ?? {});
  }

  @Delete('reports/:id')
  deleteReport(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) { return this.helper.deleteReport(user, id); }
}

/** Super admin: the AI Helper WhatsApp number, credit price, packs, businesses' credits. */
@Controller('super-admin/ai-helper')
@ApiTags('Super admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@UseInterceptors(SuperAdminAuditInterceptor)
export class SuperAdminAiHelperController {
  constructor(private readonly helper: AiHelperService) {}

  @Get()
  overview() { return this.helper.adminOverview(); }

  @Put()
  save(@Body() body: Record<string, unknown>) { return this.helper.saveAdmin(body ?? {}); }

  @Post('template')
  template(@Body() body: { action?: string }) { return this.helper.adminTemplate(body?.action === 'check' ? 'check' : 'create'); }

  @Get('packs')
  packs() { return this.helper.adminPacks(); }

  @Post('packs')
  createPack(@Body() body: { name?: string; credits?: number; price?: number; is_active?: boolean; sort_order?: number }) { return this.helper.savePack(body ?? {}); }

  @Patch('packs/:id')
  updatePack(@Param('id', ParseIntPipe) id: number, @Body() body: { name?: string; credits?: number; price?: number; is_active?: boolean; sort_order?: number }) { return this.helper.savePack(body ?? {}, id); }

  @Get('companies')
  companies() { return this.helper.adminCompanies(); }

  @Post('companies/:id/credits')
  adjust(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseIntPipe) id: number, @Body() body: { credits?: number; note?: string }) { return this.helper.adminAdjust(user, id, body ?? {}); }
}

@Module({ imports: [AuthModule], controllers: [AiHelperController, SuperAdminAiHelperController], providers: [AiHelperService], exports: [AiHelperService] })
export class AiHelperModule {}
