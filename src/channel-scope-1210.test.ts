// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';

vi.mock('./email-log.entity', () => ({ EmailLog: class EmailLog {} }));
vi.mock('./email-suppression.entity', () => ({ EmailSuppression: class EmailSuppression {} }));
vi.mock('./email-link.entity', () => ({ EmailLink: class EmailLink {} }));
vi.mock('./email-event.entity', () => ({ EmailEvent: class EmailEvent {} }));
vi.mock('./plugin', () => ({ EmailTrackingPlugin: { getUpdateChecker: () => null, getPackageName: () => 'x', getPackageVersion: () => '0' } }));

import { EmailTrackingAdminResolver } from './admin-api';
import { EmailTrackingController } from './email-tracking.controller';
import { setLicenceStatus, setOptions } from './options';

/**
 * Review 2026-12-10: the REST suppression list was channel-scoped in 0.18.0
 * but the GraphQL queries/mutations and the privacy export/erase were not —
 * a channel admin could list every channel's suppressed addresses, lift
 * another channel's entries, and export or erase any address's emails
 * across every channel. The weekly report (install-wide) likewise.
 */
function fakeRes() {
    return { statusCode: 200, body: undefined as any, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; }, setHeader() { /* */ }, send(b: any) { this.body = b; return this; } };
}
const owner: any = { activeUserId: 1, channelId: 1, channel: { code: '__default_channel__' }, userHasPermissions: () => true };
const channelAdmin: any = { activeUserId: 2, channelId: 2, channel: { code: 'licensedock' }, userHasPermissions: () => true };

function repoConn() {
    const repo = {
        find: vi.fn(async (_: any) => []),
        delete: vi.fn(async (_: any) => ({ affected: 1 })),
    };
    return { repo, conn: { rawConnection: { options: { type: 'mysql' }, getRepository: () => repo } } as any };
}

describe('GraphQL suppression list: channel scope', () => {
    it('a channel admin lists only their channel\'s entries; the default channel lists all', async () => {
        const { repo, conn } = repoConn();
        const r = new EmailTrackingAdminResolver(conn, {} as any);
        await r.huloEmailSuppressions(channelAdmin, undefined, undefined);
        expect(repo.find.mock.calls[0][0].where).toEqual({ channelId: 2 });
        await r.huloEmailSuppressions(channelAdmin, 'A@Example.com', undefined);
        expect(repo.find.mock.calls[1][0].where).toEqual({ recipient: 'a@example.com', channelId: 2 });
        await r.huloEmailSuppressions(owner, undefined, undefined);
        expect(repo.find.mock.calls[2][0].where).toEqual({});
    });

    it('a channel admin removes only their channel\'s entry and adds to their own channel', async () => {
        const { repo, conn } = repoConn();
        const tracking: any = { addSuppression: vi.fn(async () => ({})), recordAdminSuppression: vi.fn(async () => undefined) };
        const r = new EmailTrackingAdminResolver(conn, tracking);
        await r.huloRemoveEmailSuppression(channelAdmin, '5');
        expect(repo.delete).toHaveBeenLastCalledWith({ id: 5, channelId: 2 });
        await r.huloRemoveEmailSuppression(owner, '5');
        expect(repo.delete).toHaveBeenLastCalledWith({ id: 5 });
        await r.huloAddEmailSuppression(channelAdmin, { recipient: 'a@example.com', reason: 'manual', channelId: 1 });
        expect(tracking.addSuppression.mock.calls[0][3]).toBe(2);
    });
});

describe('privacy export/erase and the weekly report: default channel only', () => {
    it('refuses a channel admin', async () => {
        setOptions({ publicBaseUrl: 'https://shop.example.com' });
        setLicenceStatus({ valid: true } as any);
        const tracking: any = { privacyExport: vi.fn(), privacyErase: vi.fn(), digestPreview: vi.fn(), digest: { sendNow: vi.fn(), updateSettings: vi.fn() } };
        const c = new EmailTrackingController({} as any, tracking, {} as any);
        let res = fakeRes(); await c.privacyExport(channelAdmin, 'a@example.com', res as any);
        expect(res.statusCode).toBe(403);
        res = fakeRes(); await c.privacyErase(channelAdmin, { email: 'a@example.com', confirm: true }, res as any);
        expect(res.statusCode).toBe(403);
        res = fakeRes(); await c.digestSendTest(channelAdmin, res as any, { to: 'x@example.com' });
        expect(res.statusCode).toBe(403);
        expect(tracking.privacyExport).not.toHaveBeenCalled();
        expect(tracking.privacyErase).not.toHaveBeenCalled();
        expect(tracking.digest.sendNow).not.toHaveBeenCalled();
        tracking.privacyExport.mockResolvedValue({ email: 'a@example.com' });
        res = fakeRes(); await c.privacyExport(owner, 'a@example.com', res as any);
        expect(res.statusCode).toBe(200);
    });
});
