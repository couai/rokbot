import { isHostOnlyConnectorMeta, type ConnectorsManager } from '../../connectors/manager.js';
import { assertCallerCanSetBotToolPermissions } from '../../connectors/manager/permissions.js';
import { notFound, optBool, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

type ConnectorCall = RpcCall<{ connectors: ConnectorsManager }>;

export function setMcpToolPermissions({ deps, method, args, auth }: ConnectorCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method) ?? 'main';
  deps.auth.assertAgentAccess(auth, agentId);
  const patch = args as Parameters<ConnectorsManager['setBotToolPermissions']>[1];
  assertCallerCanSetBotToolPermissions(deps.db, auth.user.role, patch);
  const permissions = deps.connectors.setBotToolPermissions(agentId, patch);
  return { ok: true, permissions };
}

export function getMcpToolPermissions({ deps, method, args, auth }: ConnectorCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method) ?? 'main';
  deps.auth.assertAgentAccess(auth, agentId);
  const permissions = deps.connectors.getBotToolPermissions(agentId);
  return { ok: true, permissions };
}

export function list({ deps, auth }: ConnectorCall): unknown {
  const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
  const allCatalog = deps.connectors.listCatalog();
  return {
    ok: true,
    connectors: deps.connectors.listInstalledForUser(auth.user.id, role),
    catalog:
      role === 'admin'
        ? allCatalog
        : allCatalog.filter((c) => !isHostOnlyConnectorMeta({ id: c.id, kind: c.kind, category: c.category })),
  };
}

export function catalog({ deps, method, args, auth }: ConnectorCall): unknown {
  const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
  const items = deps.connectors.listCatalog(
    optStr(args, 'category', method),
    optStr(args, 'query', method),
  );
  return {
    ok: true,
    items:
      role === 'admin'
        ? items
        : items.filter((c) => !isHostOnlyConnectorMeta({ id: c.id, kind: c.kind, category: c.category })),
  };
}

export function install({ deps, args }: ConnectorCall): unknown {
  return {
    ok: true,
    connector: deps.connectors.installConnector(
      args as Parameters<ConnectorsManager['installConnector']>[0],
    ),
  };
}

export function update({ deps, method, args }: ConnectorCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  return {
    ok: true,
    connector: deps.connectors.updateConnector(
      id,
      args as Parameters<ConnectorsManager['updateConnector']>[1],
    ),
  };
}

export function deleteConnector({ deps, method, args }: ConnectorCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const deleted = deps.connectors.deleteConnector(id);
  if (!deleted) throw notFound(`connector not found: ${id}`);
  return { ok: true, id };
}

export async function test({ deps, method, args }: ConnectorCall): Promise<unknown> {
  const id = str(args, 'id', method, { min: 1 });
  return await deps.connectors.testConnector(id);
}

export function accountsAdd({ deps, method, args }: ConnectorCall): unknown {
  const connectorId = str(args, 'connectorId', method, { min: 1 });
  return {
    ok: true,
    account: deps.connectors.addAccount(
      connectorId,
      args as Parameters<ConnectorsManager['addAccount']>[1],
    ),
  };
}

export function accountsRename({ deps, method, args }: ConnectorCall): unknown {
  const connectorId = str(args, 'connectorId', method, { min: 1 });
  const accountId = str(args, 'accountId', method, { min: 1 });
  const label = str(args, 'label', method, { min: 1 });
  return {
    ok: true,
    account: deps.connectors.renameAccount(connectorId, accountId, label),
  };
}

export function accountsRemove({ deps, method, args }: ConnectorCall): unknown {
  const connectorId = str(args, 'connectorId', method, { min: 1 });
  const accountId = str(args, 'accountId', method, { min: 1 });
  deps.connectors.removeAccount(connectorId, accountId);
  return { ok: true };
}

export function importPackage({ deps, args }: ConnectorCall): unknown {
  return deps.connectors.importPackage(args.package ?? args);
}

export function exportPackage({ deps, method, args, auth }: ConnectorCall): unknown {
  const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
  return deps.connectors.exportPackage(optStr(args, 'id', method), {
    userId: auth.user.id,
    role,
  });
}

export function agentsToolPermissionsGet({ deps, method, args, auth }: ConnectorCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  return deps.connectors.getBotToolPermissions(agentId);
}

export function agentsToolPermissionsSet({ deps, method, args, auth }: ConnectorCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const patch = args as Parameters<ConnectorsManager['setBotToolPermissions']>[1];
  assertCallerCanSetBotToolPermissions(deps.db, auth.user.role, patch);
  return deps.connectors.setBotToolPermissions(agentId, patch);
}

export function getMcpState({ deps, auth }: ConnectorCall): unknown {
  const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
  return { servers: deps.connectors.listInstalledForUser(auth.user.id, role) };
}

export function getMcpCatalog({ deps, auth }: ConnectorCall): unknown {
  const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
  const items = deps.connectors.listCatalog();
  return {
    items:
      role === 'admin'
        ? items
        : items.filter((c) => !isHostOnlyConnectorMeta({ id: c.id, kind: c.kind, category: c.category })),
  };
}

export function installMcpEntry({ deps, args }: ConnectorCall): unknown {
  return { connector: deps.connectors.installConnector(args as Parameters<ConnectorsManager['installConnector']>[0]) };
}

export function removeMcpServer({ deps, method, args }: ConnectorCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'serverId', method, { min: 1 });
  deps.connectors.deleteConnector(id);
  return { ok: true };
}

export function toggleMcpToolDisabled({ deps, method, args }: ConnectorCall): unknown {
  const serverId = str(args, 'serverId', method, { min: 1 });
  const toolName = str(args, 'toolName', method, { min: 1 });
  const disabled = optBool(args, 'disabled', method) ?? true;
  return deps.connectors.toggleToolDisabled(serverId, toolName, disabled);
}
