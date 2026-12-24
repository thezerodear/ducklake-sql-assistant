import * as vscode from 'vscode';
import { SchemaManager } from '../catalog/schemaManager';
import { SqlDetector } from '../parser/sqlDetector';
import { DuckDBFunctionDefinition } from './duckdbFunctionCatalog';
import {
  buildDocUrl,
  findActiveCall,
  getFunctionDefinitions,
  splitSignatureParameters
} from './functionHelp';

export const SIGNATURE_TRIGGER_CHARACTERS = ['(', ','];
export const SIGNATURE_RETRIGGER_CHARACTERS = [','];

function buildSignatureDocumentation(def: DuckDBFunctionDefinition): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const lines: string[] = [`**Category:** \`${def.category}\``];
  if (def.aliasOf) {
    lines.push(`Alias of \`${def.aliasOf}\``);
  }
  if (def.tableFunction) {
    lines.push(`**Note:** Table function (use in \`FROM\` clause)`);
  }
  lines.push(`[DuckDB 2.0 Documentation](${buildDocUrl(def)})`);
  md.appendMarkdown(lines.join('  \n'));
  return md;
}

export class DuckLakeSignatureHelpProvider implements vscode.SignatureHelpProvider {
  private schemaManager: SchemaManager;

  constructor(schemaManager: SchemaManager) {
    this.schemaManager = schemaManager;
  }

  public provideSignatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
    _context: vscode.SignatureHelpContext
  ): vscode.ProviderResult<vscode.SignatureHelp> {
    const config = this.schemaManager.readConfig();
    const sqlDetection = SqlDetector.detect(document, position, config.enableSmartHeuristic);
    if (!sqlDetection || !sqlDetection.isSql) {
      return undefined;
    }

    const activeCall = findActiveCall(sqlDetection.sqlPrefix);
    if (!activeCall) {
      return undefined;
    }

    const defs = getFunctionDefinitions(activeCall.name);
    if (defs.length === 0) {
      return undefined;
    }

    const help = new vscode.SignatureHelp();
    help.signatures = defs.map(def => {
      const sig = new vscode.SignatureInformation(def.signature, buildSignatureDocumentation(def));
      sig.parameters = splitSignatureParameters(def.signature).map(
        param => new vscode.ParameterInformation(param)
      );
      return sig;
    });
    help.activeSignature = 0;

    const paramCount = help.signatures[0].parameters.length;
    if (paramCount === 0) {
      help.activeParameter = 0;
    } else {
      help.activeParameter = Math.min(Math.max(0, activeCall.activeParameter), paramCount - 1);
    }

    return help;
  }
}
