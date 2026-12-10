// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Vendure Admin API extensions for HULO Email Tracking.
 *
 * Mirrors the operator endpoints from the REST controller so Admin UI
 * extensions, codegen-generated TS clients and the standard GraphQL
 * playground can drive the plugin natively.
 *
 * Storefront paths (`/email-track/open/:token.gif`,
 * `/email-track/click/:token`, `/email-track/bounce-webhook`) stay REST
 * — they return non-JSON or are anonymous high-frequency.
 */
import { Injectable } from '@nestjs/common';
import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { gql } from 'graphql-tag';
import { Allow, Ctx, Permission, RequestContext, TransactionalConnection } from '@vendure/core';
import { isLicensed, premiumFeatureError, adapterFor } from '@huloglobal/vendure-licence-sdk';
import { EmailLog } from './email-log.entity';
import { EmailSuppression } from './email-suppression.entity';
import { EmailTrackingService } from './email-tracking.service';
import { getLicenceStatus, hasPremiumAccess } from './options';
import { isAddress, normaliseAddress } from './recipients';

export const emailTrackingAdminApiSchema = gql`
    type HuloEmailLog {
        id: ID!
        createdAt: DateTime!
        type: String
        recipient: String!
        subject: String
        status: String!
        openCount: Int!
        clickCount: Int!
        customerId: Int
        orderId: Int
        orderCode: String
        invoiceId: String
        smtpMessageId: String
        errorMessage: String
        firstOpenedAt: DateTime
        lastOpenedAt: DateTime
        firstClickedAt: DateTime
    }

    type HuloEmailLogList {
        items: [HuloEmailLog!]!
        totalItems: Int!
    }

    type HuloEmailTemplateStats {
        type: String!
        sent: Int!
        opened: Int!
        clicked: Int!
        bounced: Int!
        failed: Int!
        suppressed: Int!
        totalOpens: Int!
        totalClicks: Int!
        openRate: Float!
        clickRate: Float!
        ctor: Float!
    }

    type HuloEmailTemplateStatsList {
        days: Int!
        types: [HuloEmailTemplateStats!]!
    }

    type HuloEmailSuppression {
        id: ID!
        createdAt: DateTime!
        recipient: String!
        reason: String!
        note: String
        channelId: Int
    }

    type HuloEmailSuppressionList {
        items: [HuloEmailSuppression!]!
        totalItems: Int!
    }

    input HuloEmailLogFilter {
        customerId: Int
        orderId: Int
        orderCode: String
        status: String
        type: String
        recipient: String
        from: DateTime
        to: DateTime
    }

    input HuloEmailLogListOptions {
        take: Int
        skip: Int
        filter: HuloEmailLogFilter
    }

    input HuloAddSuppressionInput {
        recipient: String!
        reason: String!
        note: String
        channelId: Int
    }

    extend type Query {
        huloEmailLogs(options: HuloEmailLogListOptions): HuloEmailLogList!
        huloEmailLog(id: ID!): HuloEmailLog
        huloEmailStatsByTemplate(days: Int): HuloEmailTemplateStatsList!
        huloEmailSuppressions(recipient: String, take: Int): HuloEmailSuppressionList!
    }

    extend type Mutation {
        huloAddEmailSuppression(input: HuloAddSuppressionInput!): HuloEmailSuppression!
        huloRemoveEmailSuppression(id: ID!): Boolean!
    }
`;

/** The channel an admin read is scoped to: null for the default channel (sees everything). */
function channelScope(ctx: RequestContext): number | null {
    if (!ctx?.channelId || ctx.channel?.code === '__default_channel__' || String(ctx.channelId) === '1') return null;
    return Number(ctx.channelId);
}

@Resolver()
@Injectable()
export class EmailTrackingAdminResolver {
    constructor(
        private connection: TransactionalConnection,
        private tracking: EmailTrackingService,
    ) {}

    @Query()
    @Allow(Permission.ReadCustomer)
    async huloEmailLogs(@Ctx() ctx: RequestContext, @Args('options') options?: any): Promise<any> {
        const o = options || {};
        const f = o.filter || {};
        const take = Math.min(Math.max(Number(o.take) || 50, 1), 500);
        const skip = Math.max(Number(o.skip) || 0, 0);
        const where: string[] = [];
        const params: any[] = [];
        const int = (v: any) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
        if (f.customerId && int(f.customerId)) { where.push('\`customerId\` = ?'); params.push(int(f.customerId)); }
        if (f.orderId && int(f.orderId))       { where.push('\`orderId\` = ?'); params.push(int(f.orderId)); }
        if (f.orderCode)  { where.push('\`orderCode\` = ?'); params.push(String(f.orderCode).slice(0, 64)); }
        if (f.status)     { where.push('status = ?'); params.push(String(f.status).slice(0, 32)); }
        if (f.type)       { where.push('type = ?'); params.push(String(f.type).slice(0, 64)); }
        if (f.recipient)  { where.push('recipient LIKE ?'); params.push(`%${String(f.recipient).slice(0, 190).replace(/[\\%_]/g, m => '\\' + m)}%`); }
        if (f.from && !Number.isNaN(new Date(f.from).getTime())) { where.push('\`createdAt\` >= ?'); params.push(new Date(f.from)); }
        if (f.to && !Number.isNaN(new Date(f.to).getTime()))     { where.push('\`createdAt\` <= ?'); params.push(new Date(f.to)); }
        const scope = channelScope(ctx);
        if (scope) { where.push('\`channelId\` = ?'); params.push(scope); }
        const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';

        const items = await adapterFor(this.connection.rawConnection).query(
            `SELECT id, \`createdAt\`, type, recipient, subject, status, \`openCount\`, \`clickCount\`,
                    \`customerId\`, \`orderId\`, \`orderCode\`, \`invoiceId\`, \`smtpMessageId\`, \`errorMessage\`,
                    \`firstOpenedAt\`, \`lastOpenedAt\`, \`firstClickedAt\`
             FROM email_log${w} ORDER BY id DESC LIMIT ? OFFSET ?`,
            [...params, take, skip],
        );
        const totals = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(*) AS n FROM email_log${w}`, params,
        );
        return { items, totalItems: Number((totals as any[])[0]?.n) || 0 };
    }

    @Query()
    @Allow(Permission.ReadCustomer)
    async huloEmailLog(@Ctx() ctx: RequestContext, @Args('id') id: string): Promise<any> {
        const repo = this.connection.rawConnection.getRepository(EmailLog);
        const row = await repo.findOne({ where: { id: Number(id) } as any });
        // Same channel scope as huloEmailLogs.
        const scope = channelScope(ctx);
        if (!row || (scope && Number(row.channelId) !== scope)) return null;
        return row;
    }

    @Query()
    @Allow(Permission.ReadCustomer)
    async huloEmailStatsByTemplate(@Ctx() ctx: RequestContext, @Args('days') daysInput?: number): Promise<any> {
        if (!hasPremiumAccess()) {
            throw new Error(premiumFeatureError('vendure-plugin-email-tracking').message);
        }
        const days = Math.min(Math.max(Number(daysInput) || 30, 1), 365);
        // The Email Log's By template figures: `sent` accepted by the mail server, `failed` failed for good.
        const types = await this.tracking.statsByTemplate(days, channelScope(ctx));
        return { days, types: types.map(t => ({ ...t, type: t.type || '(unspecified)' })) };
    }

    @Query()
    @Allow(Permission.ReadCustomer)
    async huloEmailSuppressions(@Ctx() ctx: RequestContext, @Args('recipient') recipient?: string, @Args('take') take?: number): Promise<any> {
        const n = Math.min(Math.max(Number(take) || 200, 1), 1000);
        const repo = this.connection.rawConnection.getRepository(EmailSuppression);
        // Same channel scope as the REST list (0.18.0): the list is install-wide and its other rows are other channels' customers.
        const scope = channelScope(ctx);
        const where: any = {
            ...(recipient ? { recipient: normaliseAddress(recipient) || String(recipient).toLowerCase() } : {}),
            ...(scope ? { channelId: scope } : {}),
        };
        const items = await repo.find({ where, take: n, order: { id: 'DESC' } });
        return { items, totalItems: items.length };
    }

    @Mutation()
    @Allow(Permission.UpdateCustomer)
    async huloAddEmailSuppression(@Ctx() ctx: RequestContext, @Args('input') input: any): Promise<any> {
        if (!input?.recipient || !input?.reason) throw new Error('recipient and reason are required');
        if (!isAddress(String(input.recipient).trim())) throw new Error('recipient must be one email address');
        if (!['hard-bounce', 'complaint', 'manual', 'unsubscribe'].includes(String(input.reason))) throw new Error('reason must be hard-bounce, complaint, manual or unsubscribe');
        // A channel admin's entry is always their own channel's (as the REST route).
        const scope = channelScope(ctx);
        const channelId = scope ?? (input.channelId ? Number(input.channelId) : undefined);
        const row = await this.tracking.addSuppression(
            normaliseAddress(String(input.recipient)),
            String(input.reason),
            input.note ? String(input.note).slice(0, 2000) : undefined,
            channelId,
        );
        await this.tracking.recordAdminSuppression(String(input.recipient), String(input.reason),
            ctx.activeUserId != null ? String(ctx.activeUserId) : null, channelId ?? null);
        return row;
    }

    @Mutation()
    @Allow(Permission.UpdateCustomer)
    async huloRemoveEmailSuppression(@Ctx() ctx: RequestContext, @Args('id') id: string): Promise<boolean> {
        const repo = this.connection.rawConnection.getRepository(EmailSuppression);
        // A channel admin lifts only their own channel's entries.
        const scope = channelScope(ctx);
        const result = await repo.delete({ id: Number(id), ...(scope ? { channelId: scope } : {}) } as any);
        return !!result.affected;
    }
}
