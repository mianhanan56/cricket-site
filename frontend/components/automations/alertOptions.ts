import { triggerSpec, type ScopeKind, type TriggerKind } from '@/lib/automations';
import type { IconName } from '../ui/Icon';

export const TRIGGER_ICON: Record<TriggerKind, IconName> = {
  MATCH_START: 'live',
  WICKET: 'flag',
  SIX: 'bolt',
  FOUR: 'arrowRight',
  FIFTY: 'star',
  HUNDRED: 'trophy',
  TEAM_MILESTONE: 'teams',
  CLOSE_CHASE: 'signal',
  STOPPAGE: 'cloud',
  RESULT: 'check',
  TOURNAMENT_MILESTONE: 'rankings',
};

export const SCOPE_LABEL: Record<ScopeKind, string> = {
  ANY: 'Any match',
  FOLLOWED: 'What I follow',
  TEAM: 'Team',
  SERIES: 'Series',
  MATCH: 'Live match',
  PLAYER: 'Player',
};

const PRESET_ORDER: TriggerKind[] = ['MATCH_START', 'WICKET', 'FIFTY', 'HUNDRED', 'TEAM_MILESTONE', 'SIX', 'FOUR', 'CLOSE_CHASE', 'STOPPAGE', 'RESULT'];

// Only moments the engine can actually detect today.
export const PRESETS = PRESET_ORDER.map(triggerSpec)
  .filter((t) => t.available)
  .map(({ kind, label }) => ({ trigger: kind, label }));
