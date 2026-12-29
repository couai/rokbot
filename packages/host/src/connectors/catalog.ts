import type { DeclarativeHttpActionDef, CatalogEntry } from './catalog/types.js';
import { CUA_DRIVER_TOOLS, CUA_DRIVER_CATALOG_ITEM } from './catalog/cua-driver.js';
import { LOCAL_MCP_ENTRIES } from './catalog/local-mcp.js';
import { OFFICE_ENTRIES } from './catalog/office.js';
import { COMMUNICATION_ENTRIES } from './catalog/communication.js';
import { DEVELOPMENT_ENTRIES } from './catalog/development.js';
import { DATA_ENTRIES } from './catalog/data.js';
import { SALES_ENTRIES } from './catalog/sales.js';
import { FINANCE_ENTRIES } from './catalog/finance.js';
import { DESIGN_ENTRIES } from './catalog/design.js';

export type { DeclarativeHttpActionDef, CatalogEntry };
export { CUA_DRIVER_TOOLS, CUA_DRIVER_CATALOG_ITEM };

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  ...LOCAL_MCP_ENTRIES,
  ...OFFICE_ENTRIES,
  ...COMMUNICATION_ENTRIES,
  ...DEVELOPMENT_ENTRIES,
  ...DATA_ENTRIES,
  ...SALES_ENTRIES,
  ...FINANCE_ENTRIES,
  ...DESIGN_ENTRIES,
];

export function findCatalogItem(id: string): CatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((c) => c.id === id || c.slug === id);
}
