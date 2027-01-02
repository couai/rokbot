import fs from 'node:fs';
import path from 'node:path';
import { getPluginEngine } from '../../plugins/engine.js';
import { readImageDimensions } from '../../server/attachments.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import { runBoxBrowserAction, validateBrowserUrl, validateUploadPaths } from '../box-browser.js';
import {
  OASIS_MAX_HTML_BYTES,
  OASIS_MAX_PDF_BYTES,
  OASIS_MAX_PNG_BYTES,
  type OasisClientConfig,
  runOasisAction,
} from '../oasis-browser.js';
import { compileVmprintPdf, type VmprintMargins, type VmprintPageSize, type VmprintPreset } from '../vmprint-doc.js';
import { extractDocumentHighlights } from '../card-renderer.js';
import { hasForbiddenHiddenSegment } from './exec-box-cua.js';
import { BOX_UNCONFIGURED_MSG, BOX_DISABLED_MSG } from './policy.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export async function execPdfBrowserPluginsTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  const hooks = runner.getHooks();
  if (toolName === 'render_pdf') {
    try {
      let md = typeof args.markdown === 'string' ? args.markdown : undefined;
      let html = typeof args.html === 'string' && args.html.trim() ? args.html : undefined;
      let docJson =
        args.documentJson && typeof args.documentJson === 'object'
          ? (args.documentJson as Record<string, unknown>)
          : typeof args.documentJson === 'string' && args.documentJson.trim()
            ? args.documentJson
            : undefined;
      if (!md && !html && !docJson && typeof args.canvasId === 'string' && args.canvasId.trim()) {
        const cRow = runner.db.db
          .prepare('SELECT title, html, source_tsx FROM canvases WHERE id = ? AND agent_id = ?')
          .get(args.canvasId.trim(), convId) as { title?: string; html?: string; source_tsx?: string } | undefined;
        if (!cRow) {
          return { output: { ok: false, error: `Canvas not found: ${args.canvasId}` }, isError: true };
        }
        const rawHtml = typeof cRow.html === 'string' && cRow.html.trim() ? cRow.html : undefined;
        if (rawHtml) {
          html = rawHtml;
        }
        const bodyText = rawHtml
          ? rawHtml
              .replace(/<style[\s\S]*?<\/style>/gi, ' ')
              .replace(/<script[\s\S]*?<\/script>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          : String(cRow.source_tsx ?? '');
        md = `# ${cRow.title ?? 'Document'}\n\n${bodyText}`;
      }
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
      const preset =
        args.preset === 'academic' || args.preset === 'clean' || args.preset === 'report'
          ? (args.preset as VmprintPreset)
          : 'report';
      const pageSize =
        args.pageSize === 'LETTER' || args.pageSize === 'A5' || args.pageSize === 'A4'
          ? (args.pageSize as VmprintPageSize)
          : 'A4';
      const margins =
        args.margins && typeof args.margins === 'object' && !Array.isArray(args.margins)
          ? (args.margins as VmprintMargins)
          : undefined;
      const rawName =
        typeof args.fileName === 'string' && args.fileName.trim()
          ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
          : `${(title || 'document').replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 60)}.pdf`;
      const safeBase = rawName || 'document.pdf';
      const safeName = safeBase.toLowerCase().endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
      const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
      const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);

      const compiled = await compileVmprintPdf({
        markdown: html ? undefined : md,
        html,
        documentJson: docJson,
        title,
        preset,
        pageSize,
        margins,
      });
      await fs.promises.mkdir(attDir, { recursive: true });
      await fs.promises.writeFile(absPath, compiled.buffer);

      runner.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(uuid(), convId, userId, safeName, absPath, 'application/pdf', compiled.byteLength, sha256Hex(compiled.buffer), Date.now());

      const sendToChat = args.sendToChat !== false;
      const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
      const docMeta = extractDocumentHighlights(md);
      return {
        output: {
          ok: true,
          engine: compiled.engine,
          path: absPath,
          fileName: safeName,
          mimeType: 'application/pdf',
          pageCount: compiled.pageCount,
          sizeBytes: compiled.byteLength,
          usedCjkFont: compiled.usedCjkFont,
          sentToChat: sendToChat,
        },
        ...(sendToChat
          ? {
              fileAttachment: {
                path: absPath,
                fileName: safeName,
                mimeType: 'application/pdf',
                sizeBytes: compiled.byteLength,
                ...(caption ? { caption } : {}),
              },
              renderedCard: {
                cardType: 'document-card',
                title: title || safeName,
                subtitle: `${compiled.pageCount} ${compiled.pageCount === 1 ? 'page' : 'pages'} · ${pageSize} · ${preset}`,
                ...(docMeta.excerpt ? { summary: docMeta.excerpt } : {}),
                data: {
                  path: absPath,
                  fileName: safeName,
                  mimeType: 'application/pdf',
                  pageCount: compiled.pageCount,
                  sizeBytes: compiled.byteLength,
                  preset,
                  pageSize,
                  engine: compiled.engine,
                  usedCjkFont: compiled.usedCjkFont,
                  highlights: docMeta.highlights,
                  ...(docMeta.excerpt ? { excerpt: docMeta.excerpt } : {}),
                  ...(caption ? { caption } : {}),
                },
              },
            }
          : {}),
      };
    } catch (err) {
      return {
        output: { ok: false, error: err instanceof Error ? err.message : String(err) },
        isError: true,
      };
    }
  }

  if (
    toolName === 'oasis_browse' ||
    toolName === 'oasis_act' ||
    toolName === 'oasis_print_pdf' ||
    toolName === 'oasis_render_png'
  ) {
    try {
      const nextArgs: Record<string, unknown> = { ...args };
      if (typeof nextArgs.canvasId === 'string' && nextArgs.canvasId.trim() && !nextArgs.html && !nextArgs.url) {
        const cRow = runner.db.db
          .prepare('SELECT title, html, source_tsx FROM canvases WHERE id = ? AND agent_id = ?')
          .get(nextArgs.canvasId.trim(), convId) as { title?: string; html?: string; source_tsx?: string } | undefined;
        if (!cRow) {
          return { output: { ok: false, error: `Canvas not found: ${nextArgs.canvasId}` }, isError: true };
        }
        nextArgs.html = cRow.html || '';
        if (!nextArgs.title && cRow.title) nextArgs.title = cRow.title;
      }
      if (typeof nextArgs.html === 'string') {
        const htmlBytes = Buffer.byteLength(nextArgs.html, 'utf8');
        if (htmlBytes > OASIS_MAX_HTML_BYTES) {
          return {
            output: {
              ok: false,
              error: `Oasis html payload exceeds maximum size (${htmlBytes} bytes > ${OASIS_MAX_HTML_BYTES} bytes)`,
            },
            isError: true,
          };
        }
      }
      const fetchImpl = hooks.fetchImpl;
      const oasisCfg: OasisClientConfig = {
        ...(fetchImpl ? { fetchImpl: fetchImpl as unknown as typeof fetch } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(typeof opts?.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
      };
      if (toolName === 'oasis_browse') {
        return await runOasisAction(convId, 'open', nextArgs, oasisCfg);
      }
      if (toolName === 'oasis_act') {
        const act = String(nextArgs.action ?? '').toLowerCase();
        if (act === 'close') return await runOasisAction(convId, 'close', nextArgs, oasisCfg);
        if (act === 'find' || act === 'diff') return await runOasisAction(convId, 'observe', nextArgs, oasisCfg);
        return await runOasisAction(convId, 'act', nextArgs, oasisCfg);
      }
      if (toolName === 'oasis_print_pdf') {
        const res = await runOasisAction(convId, 'print', nextArgs, oasisCfg);
        if (res.isError || typeof res.output.pdfBase64 !== 'string') return res;
        const maxPdfBase64Chars = Math.ceil((OASIS_MAX_PDF_BYTES * 4) / 3) + 4;
        if (res.output.pdfBase64.length > maxPdfBase64Chars) {
          return {
            output: { ok: false, error: `Oasis PDF payload exceeds maximum size (${OASIS_MAX_PDF_BYTES} bytes)` },
            isError: true,
          };
        }
        const pdfBuf = Buffer.from(res.output.pdfBase64, 'base64');
        if (pdfBuf.length === 0 || pdfBuf.length > OASIS_MAX_PDF_BYTES) {
          return {
            output: {
              ok: false,
              error:
                pdfBuf.length === 0
                  ? 'Oasis returned empty PDF payload'
                  : `Oasis PDF payload exceeds maximum size (${pdfBuf.length} bytes > ${OASIS_MAX_PDF_BYTES} bytes)`,
            },
            isError: true,
          };
        }
        const rawName =
          typeof args.fileName === 'string' && args.fileName.trim()
            ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
            : `${String(res.output.title || args.title || 'oasis-page').replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 60)}.pdf`;
        const safeBase = rawName || 'oasis-page.pdf';
        const safeName = safeBase.toLowerCase().endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
        const attDir = path.join(runner.db.agentsDir, convId, 'attachments');
        await fs.promises.mkdir(attDir, { recursive: true });
        const absPath = path.join(attDir, `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`);
        await fs.promises.writeFile(absPath, pdfBuf);
        runner.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(uuid(), convId, userId, safeName, absPath, 'application/pdf', pdfBuf.length, sha256Hex(pdfBuf), Date.now());
        const sendToChat = args.sendToChat !== false;
        const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
        return {
          output: { ok: true, engine: 'oasis', path: absPath, fileName: safeName, sizeBytes: pdfBuf.length, url: res.output.url, sentToChat: sendToChat },
          ...(sendToChat
            ? {
                fileAttachment: { path: absPath, fileName: safeName, mimeType: 'application/pdf', sizeBytes: pdfBuf.length, ...(caption ? { caption } : {}) },
                renderedCard: {
                  cardType: 'document-card',
                  title: String(res.output.title || args.title || safeName),
                  subtitle: 'PDF · Oasis',
                  ...(caption ? { summary: caption } : {}),
                  data: {
                    path: absPath,
                    fileName: safeName,
                    mimeType: 'application/pdf',
                    sizeBytes: pdfBuf.length,
                    engine: 'oasis',
                    ...(typeof res.output.url === 'string' ? { url: res.output.url } : {}),
                    ...(caption ? { caption } : {}),
                  },
                },
              }
            : {}),
        };
      }
      // oasis_render_png
      const res = await runOasisAction(convId, 'screenshot', nextArgs, oasisCfg);
      if (res.isError || typeof res.output.pngBase64 !== 'string') return res;
      const maxPngBase64Chars = Math.ceil((OASIS_MAX_PNG_BYTES * 4) / 3) + 4;
      if (res.output.pngBase64.length > maxPngBase64Chars) {
        return {
          output: { ok: false, error: `Oasis PNG payload exceeds maximum size (${OASIS_MAX_PNG_BYTES} bytes)` },
          isError: true,
        };
      }
      const pngBuf = Buffer.from(res.output.pngBase64, 'base64');
      if (pngBuf.length === 0 || pngBuf.length > OASIS_MAX_PNG_BYTES) {
        return {
          output: {
            ok: false,
            error:
              pngBuf.length === 0
                ? 'Oasis returned empty PNG payload'
                : `Oasis PNG payload exceeds maximum size (${pngBuf.length} bytes > ${OASIS_MAX_PNG_BYTES} bytes)`,
          },
          isError: true,
        };
      }
      const rawName =
        typeof args.fileName === 'string' && args.fileName.trim()
          ? path.basename(args.fileName.trim()).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 80)
          : `oasis-render-${Date.now()}.png`;
      const safeBase = rawName || `oasis-render-${Date.now()}.png`;
      const safeName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
      const dims = readImageDimensions(pngBuf);
      const caption = typeof args.caption === 'string' && args.caption.trim() ? args.caption.trim() : undefined;
      const att = await runner.saveImageAttachment(convId, userId, safeName, pngBuf, 'image/png', dims?.width ?? 0, dims?.height ?? 0, caption);
      const sendToChat = args.sendToChat !== false;
      return {
        output: {
          ok: true,
          engine: 'oasis',
          path: att.path,
          fileName: att.fileName,
          width: att.width,
          height: att.height,
          sizeBytes: att.sizeBytes,
          attachedToVision: true,
          sentToChat: sendToChat,
        },
        visionAttachments: [
          {
            path: att.path,
            mimeType: att.mimeType,
            width: att.width,
            height: att.height,
            sizeBytes: att.sizeBytes,
            observationNote: `Oasis rendered PNG (${att.width}x${att.height}px)`,
          },
        ],
        ...(sendToChat ? { imageAttachment: att } : {}),
      };
    } catch (err) {
      return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  if (
    toolName === 'box_browser_navigate' ||
    toolName === 'box_browser_snapshot' ||
    toolName === 'box_browser_act' ||
    toolName === 'box_browser_eval' ||
    toolName === 'box_browser_tabs' ||
    toolName === 'box_browser_console'
  ) {
    const resolvedBrowserBox = runner.boxManager.resolveBoxForAgent(convId, userId);
    if (resolvedBrowserBox.kind === 'host') {
      return {
        output: {
          error:
            'E_NO_BOX_BROWSER: box_browser_* requires a container Box with built-in Chromium CDP (unavailable in boxMode=host). Use WebSearch, WebFetch, Oasis, or paired Desktop CUA instead.',
          code: 'E_NO_BOX_BROWSER',
        },
        isError: true,
      };
    }
    if (toolName === 'box_browser_navigate' && String(args.action ?? 'goto').toLowerCase() === 'goto') {
      try {
        validateBrowserUrl(String(args.url ?? ''));
      } catch (err) {
        return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }
    if (toolName === 'box_browser_tabs' && String(args.action ?? 'list').toLowerCase() === 'new' && typeof args.url === 'string' && args.url.trim()) {
      try {
        validateBrowserUrl(args.url);
      } catch (err) {
        return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }
    if (toolName === 'box_browser_act' && String(args.action ?? '').toLowerCase() === 'upload') {
      try {
        validateUploadPaths(args.files);
      } catch (err) {
        return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }
    const op = toolName.replace('box_browser_', '') as 'navigate' | 'snapshot' | 'act' | 'eval' | 'tabs' | 'console';
    try {
      const outcome = await runner.withBoxClientRetry(convId, userId, (boxClient) =>
        runBoxBrowserAction(boxClient, op, args, { ownerUserId: userId }),
      );
      if (outcome.missing) return { output: { error: BOX_UNCONFIGURED_MSG }, isError: true };
      return outcome.value;
    } catch (err) {
      return {
        output: { ok: false, error: err instanceof Error ? err.message : String(err) },
        isError: true,
      };
    }
  }

  if (toolName === 'request_connector_auth') {
    const rawQuery = String(args.connectorId ?? args.app ?? args.name ?? '').trim();
    if (!rawQuery) {
      return { output: { error: 'connectorId is required' }, isError: true };
    }
    const qLower = rawQuery.toLowerCase();
    const catalog = runner.connectors?.listCatalog() ?? [];
    const catEntry =
      runner.connectors?.findCatalogEntry(rawQuery) ??
      catalog.find(
        (c) =>
          c.id.toLowerCase() === qLower ||
          c.name.toLowerCase() === qLower ||
          c.name.toLowerCase().includes(qLower) ||
          c.id.toLowerCase().includes(qLower),
      );
    if (!catEntry) {
      return {
        output: { error: `Unknown connector: ${rawQuery}. Open rokbot://app/v1/connectors?tab=catalog to browse available apps.` },
        isError: true,
      };
    }
    const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
    const installed = runner.connectors?.getConnectorForUser(catEntry.id, userId, callerRole) ?? null;
    const alreadyConnected = Boolean(installed && installed.accounts.some((a) => a.status === 'active'));
    if (alreadyConnected) {
      return {
        output: {
          ok: true,
          alreadyConnected: true,
          connectorId: catEntry.id,
          name: catEntry.name,
          message: `${catEntry.name} is already connected.`,
        },
      };
    }
    const reason =
      typeof args.reason === 'string' && args.reason.trim()
        ? args.reason.trim()
        : `Authorize ${catEntry.name} so the bot can access it on your behalf.`;
    return {
      output: {
        ok: true,
        status: 'auth_requested',
        connectorId: catEntry.id,
        name: catEntry.name,
        reason,
      },
      renderedCard: {
        cardType: 'connector-auth',
        title: catEntry.name,
        subtitle: reason,
        data: {
          connectorId: catEntry.id,
          name: catEntry.name,
          description: catEntry.description,
          connectionMode: catEntry.connectionMode ?? (catEntry.mcpEndpointUrl ? 'remote-mcp-oauth' : 'oauth'),
          composioToolkit: catEntry.composioToolkit,
          status: 'auth-required',
          reason,
        },
      },
    };
  }

  if (runner.connectors) {
    const callerRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
    const owner = runner.connectors.findToolOwner(toolName, { userId, role: callerRole });
    if (owner) {
      const execOut = await runner.connectors.executeTool(
        owner.connector.id,
        owner.tool.name,
        args,
        { userId, role: callerRole, agentId },
        opts?.signal,
      );
      if (execOut.authRequired) {
        return {
          output: execOut.output,
          isError: true,
          renderedCard: {
            cardType: 'connector-auth',
            title: execOut.authRequired.connectorName,
            subtitle: execOut.authRequired.reason,
            data: {
              connectorId: execOut.authRequired.connectorId,
              name: execOut.authRequired.connectorName,
              status: 'auth-required',
              reason: execOut.authRequired.reason,
            },
          },
        };
      }
      return execOut;
    }
  }

  const pluginEngine = getPluginEngine(runner.db);
  if (pluginEngine.findEnabledTool(toolName)) {
    return await pluginEngine.executeTool(agentId, userId, toolName, args, {
      conversationAgentId: convId,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      readBoxFile: async (boxPath: string, maxBytes: number) => {
        const normalizedBoxPath = path.posix.normalize(boxPath.replace(/\\/g, '/'));
        if (hasForbiddenHiddenSegment(boxPath) || hasForbiddenHiddenSegment(normalizedBoxPath)) {
          return { ok: false, error: 'access to credential or forbidden path is blocked' };
        }
        const resolvedBox = runner.boxManager.resolveBoxForAgent(convId, userId);
        if (resolvedBox.kind === 'none') {
          return { ok: false, error: BOX_DISABLED_MSG };
        }
        if (resolvedBox.kind === 'unavailable') {
          return {
            ok: false,
            error: resolvedBox.reason ?? 'Bound box is unavailable',
            code: resolvedBox.errorCode,
          };
        }
        try {
          const readRes = await runner.withBoxClientRetry(convId, userId, async (client) => {
            const chunks: Buffer[] = [];
            let offset = 0;
            let totalRead = 0;
            const maxPages = Math.ceil((maxBytes + 1) / 1048576) + 2;
            for (let page = 0; page < maxPages; page++) {
              opts?.signal?.throwIfAborted();
              const res = await client.readFileChunk(boxPath, offset, 1048576);
              if (res.path && hasForbiddenHiddenSegment(res.path)) {
                return { forbidden: true as const };
              }
              const chunk = Buffer.from(res.data ?? '', 'base64');
              if (chunk.length > 0) {
                totalRead += chunk.length;
                if (totalRead > maxBytes) {
                  return { tooLarge: true as const, totalRead };
                }
                chunks.push(chunk);
                offset += chunk.length;
              }
              if (res.eof || chunk.length === 0 || (res.size > 0 && offset >= res.size)) {
                break;
              }
            }
            return { tooLarge: false as const, buf: Buffer.concat(chunks) };
          });
          if (readRes.missing) {
            return { ok: false, error: BOX_UNCONFIGURED_MSG };
          }
          if ('forbidden' in readRes.value && readRes.value.forbidden) {
            return { ok: false, error: 'access to credential or forbidden path is blocked' };
          }
          if (readRes.value.tooLarge) {
            return {
              ok: false,
              error: `file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${(readRes.value.totalRead / (1024 * 1024)).toFixed(2)} MiB)`,
            };
          }
          return {
            ok: true,
            bytes: readRes.value.buf,
            fileName: path.posix.basename(boxPath.replace(/\\/g, '/')) || 'image',
          };
        } catch (err) {
          if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw err;
          }
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });
  }

  const targetRole: 'admin' | 'member' = runner.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
  const desktopPluginTool = runner.cuaRelay?.findOnlinePluginTool(toolName, userId, targetRole);
  if (desktopPluginTool && desktopPluginTool.computerId && runner.cuaRelay) {
    const res = await runner.cuaRelay.dispatchPluginCommand(
      desktopPluginTool.computerId,
      {
        pluginId: desktopPluginTool.pluginId,
        command: 'tool',
        tool: desktopPluginTool.name,
        input: args,
      },
      opts?.timeoutMs ?? 30_000,
      {
        userId,
        role: targetRole,
        agentId,
        conversationAgentId: convId,
        signal: opts?.signal,
      },
    );
    return {
      output: res.ok ? (res.data ?? { ok: true }) : { ok: false, error: res.error ?? 'Desktop plugin command failed' },
      ...(res.ok ? {} : { isError: true }),
    };
  }

  return null;
}
