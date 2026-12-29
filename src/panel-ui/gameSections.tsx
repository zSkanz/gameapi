import type { ReactNode } from 'react';
import {
  Activity,
  Boxes,
  Code2,
  Eraser,
  Filter,
  Gamepad2,
  Hash,
  Image,
  KeyRound,
  MessageSquare,
  Package,
  ScrollText,
  Send,
  SlidersHorizontal,
  Ticket,
  TrendingUp,
  UsersRound,
} from 'lucide-react';
import type { Game } from './api';

export interface GameSection {
  to: string;
  label: string;
  icon: ReactNode;
  count?: number;
  /** Erases data: set apart from the rest. */
  danger?: boolean;
}

export interface GameSectionGroup {
  label: string;
  items: GameSection[];
}

/**
 * Every section of a game, grouped by what it is for. The one list behind the game's side
 * navigation, its small-screen picker and the command palette, so none of them can miss a section.
 * Sections follow the person's role in the game's project; the server enforces the same.
 */
export function gameSections(g: Game): GameSectionGroup[] {
  const { can } = g;
  const size = 15;
  const groups: { label: string; items: (GameSection | false)[] }[] = [
    {
      label: 'Economy',
      items: [
        can.stock && { to: 'stock', label: 'Stock', icon: <Package size={size} />, count: g.stockKeys },
        can.serial && { to: 'serial', label: 'Serials', icon: <Hash size={size} />, count: g.serialKeys },
        can.rap && { to: 'rap', label: 'RAP', icon: <TrendingUp size={size} /> },
      ],
    },
    {
      label: 'Players',
      items: [
        can.events && { to: 'events', label: 'Events', icon: <ScrollText size={size} /> },
        can.groups && { to: 'groups', label: 'Groups', icon: <UsersRound size={size} /> },
        can.codes && { to: 'codes', label: 'Redeem codes', icon: <Ticket size={size} /> },
        can.images && { to: 'images', label: 'Images', icon: <Image size={size} /> },
        can.funnel && { to: 'funnels', label: 'Funnels', icon: <Filter size={size} />, count: g.funnels },
      ],
    },
    {
      label: 'Operations',
      items: [
        { to: 'status', label: 'Status', icon: <Activity size={size} /> },
        can.config && { to: 'config', label: 'Config', icon: <SlidersHorizontal size={size} />, count: g.configs },
        can.scripts && { to: 'scripts', label: 'Scripts', icon: <Code2 size={size} /> },
      ],
    },
    {
      label: 'Integrations',
      items: [
        { to: 'webhook', label: 'Discord log', icon: <MessageSquare size={size} /> },
        can.relay && { to: 'relay', label: 'Webhook relay', icon: <Send size={size} /> },
        { to: 'roblox', label: 'Roblox', icon: <Gamepad2 size={size} /> },
      ],
    },
    {
      label: 'Setup',
      items: [
        can.keys && { to: 'keys', label: 'API keys', icon: <KeyRound size={size} />, count: g.activeKeys },
        { to: 'client', label: 'Client', icon: <Boxes size={size} /> },
        can.purge && { to: 'reset', label: 'Reset data', icon: <Eraser size={size} />, danger: true },
      ],
    },
  ];
  return groups
    .map((group) => ({ label: group.label, items: group.items.filter((s): s is GameSection => s !== false) }))
    .filter((group) => group.items.length > 0);
}
