// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The tools the `agentic` planner may use (R3-01), generated from the tool registry instead of
 * a list written in the prompt.
 *
 * The list is the registry's strategy-safe tools that may run automatically for a tenant: the
 * same filter the strategy tool executor applies when a step runs, so the planner is never told
 * about a tool its plan could not execute. The registry is passed in (the strategy loads it
 * lazily), so this module does not import it.
 */

interface CatalogTool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface ToolRegistryView<T extends CatalogTool = CatalogTool> {
  listStrategyTools(): T[];
  get(name: string): T | undefined;
  isTenantAutoExecutable(name: string, tool: T): boolean;
}

const DESCRIPTION_MAX_CHARS = 240;

export function agenticToolNames<T extends CatalogTool>(registry: ToolRegistryView<T>): string[] {
  return registry
    .listStrategyTools()
    .filter((tool) => registry.isTenantAutoExecutable(tool.name, tool))
    .map((tool) => tool.name)
    .sort();
}

/** One line per tool: name, description and its argument names (required ones marked). */
export function renderAgenticToolCatalog<T extends CatalogTool>(registry: ToolRegistryView<T>, names: readonly string[]): string {
  if (names.length === 0) return 'No tools are available: plan only llm_call steps.';
  const lines = names.map((name) => {
    const registration = registry.get(name);
    const description = (registration?.description ?? '').replace(/\s+/g, ' ').slice(0, DESCRIPTION_MAX_CHARS);
    const parameters = (registration?.parameters ?? {}) as { properties?: Record<string, unknown>; required?: unknown };
    const required = new Set(Array.isArray(parameters.required) ? parameters.required.map(String) : []);
    const args = Object.keys(parameters.properties ?? {}).map((key) => (required.has(key) ? `${key}*` : key));
    return `- ${name}(${args.join(', ')}): ${description}`;
  });
  return `Available tools (arguments marked * are required). Use only these names in tool_call steps:\n${lines.join('\n')}`;
}
