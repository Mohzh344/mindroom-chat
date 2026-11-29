export const SCOPE_GROUP_IDS = ['group:unspaced', 'group:dm', 'group:agent'] as const;
export type ScopeGroupId = (typeof SCOPE_GROUP_IDS)[number];
export type ScopeRuleId = `room:${string}` | `space:${string}` | ScopeGroupId;
export type ThreadScopeRules = { include?: ScopeRuleId[]; exclude?: ScopeRuleId[] };

const isScopeRule = (rule: unknown): rule is ScopeRuleId =>
  typeof rule === 'string' &&
  (/^(room|space):\S+$/.test(rule) || SCOPE_GROUP_IDS.some((id) => id === rule));

const ruleSet = (rules: unknown) => new Set(Array.isArray(rules) ? rules.filter(isScopeRule) : []);

/** Normalize storage, not catalog membership: a valid rule for a missing room stays active. */
export const normalizeThreadScope = (
  value: unknown,
  legacyRooms?: unknown
): ThreadScopeRules | undefined => {
  const scope = typeof value === 'object' && value !== null ? value : undefined;
  const legacy = Array.isArray(legacyRooms)
    ? legacyRooms.flatMap((id) => (typeof id === 'string' ? [`room:${id}`] : []))
    : [];
  const exclude = ruleSet(scope && 'exclude' in scope ? scope.exclude : undefined);
  const include = [...ruleSet(scope && 'include' in scope ? scope.include : legacy)]
    .filter((id) => !exclude.has(id))
    .sort();
  if (include.length === 0 && exclude.size === 0) return undefined;
  return {
    ...(include.length ? { include } : {}),
    ...(exclude.size ? { exclude: [...exclude].sort() } : {}),
  };
};

export const hasThreadScopeRules = (scope: ThreadScopeRules | undefined): boolean =>
  Boolean(scope?.include?.length || scope?.exclude?.length);

export type ScopeRuleMode = keyof ThreadScopeRules;

export const removeScopeRule = (
  scope: ThreadScopeRules | undefined,
  mode: ScopeRuleMode,
  id: ScopeRuleId
) => normalizeThreadScope({ ...scope, [mode]: scope?.[mode]?.filter((rule) => rule !== id) });

export const getScopeRuleChips = (scope: ThreadScopeRules | undefined) =>
  (['include', 'exclude'] as const).flatMap((mode) =>
    (scope?.[mode] ?? []).map((id) => ({ id, mode }))
  );
