import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The Roblox package (the Luau client) served from /docs for download.
 *
 * The source lives at clients/roblox/GameApiClient.lua. The build copies it to
 * dist/client/GameApiClient.lua, because the runtime image ships only dist/. In development
 * (tsx, vitest) it is read straight from the repo.
 */
const CANDIDATES = [
  path.resolve(__dirname, '../../client/GameApiClient.lua'), // dist/core/docs -> dist/client
  path.resolve(__dirname, '../../../clients/roblox/GameApiClient.lua'), // src/core/docs -> repo
];

let cached: string | null | undefined;

export function clientSource(): string | null {
  if (cached !== undefined) return cached;
  cached = null;
  for (const file of CANDIDATES) {
    try {
      cached = readFileSync(file, 'utf8');
      break;
    } catch {
      // try the next location
    }
  }
  return cached;
}

/** XML-escape for text inside <string>. CDATA would break on a literal "]]>" in the source. */
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A Roblox XML model (.rbxmx) holding one ModuleScript named GameApiClient. Studio imports it
 * with "Insert from File" or by dragging the file into the Explorer.
 */
export function clientRbxmx(source: string): string {
  return [
    '<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">',
    '\t<Item class="ModuleScript" referent="RBX0">',
    '\t\t<Properties>',
    '\t\t\t<string name="Name">GameApiClient</string>',
    `\t\t\t<ProtectedString name="Source">${xml(source)}</ProtectedString>`,
    '\t\t</Properties>',
    '\t</Item>',
    '</roblox>',
    '',
  ].join('\n');
}
