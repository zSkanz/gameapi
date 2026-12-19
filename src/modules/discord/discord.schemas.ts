import { z } from 'zod';
import { GAME_ID_REGEX } from '../../core/constants';
import { GAME_KEY_PERMISSIONS } from '../../core/access/permissions';
import { SCRIPT_ID_REGEX } from '../scripts/scripts.schemas';
import { LANGUAGES } from './discord.i18n';

/** Discord's own rule for command and option names (lower case for slash commands). */
export const COMMAND_NAME_REGEX = /^[-_\p{Ll}\p{Lo}\p{N}]{1,32}$/u;
export const MAX_CUSTOM_COMMANDS = 50;

export const OPTION_TYPES = ['string', 'integer', 'number', 'boolean', 'user', 'attachment'] as const;
export type OptionType = (typeof OPTION_TYPES)[number];

export const BUILTINS = ['image', 'leaderboard', 'rap'] as const;
export type Builtin = (typeof BUILTINS)[number];

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });

const Snowflake = z.string().regex(/^\d{15,25}$/, 'Discord ids are 15-25 digits.');
const CommandName = z.string().regex(COMMAND_NAME_REGEX, 'Command names are lower case, 1-32 characters, letters, digits, - and _.');
const Description = z.string().trim().min(1).max(100);

export const CustomCommand = z
  .object({
    name: CommandName,
    description: Description,
    scriptId: z.string().regex(SCRIPT_ID_REGEX),
    /** The script route the command calls with POST, e.g. "/discord/daily". */
    path: z.string().regex(/^\/[A-Za-z0-9_\-/.:]{0,200}$/).default('/'),
    /** Only the person who ran the command sees the answer. */
    ephemeral: z.boolean().default(false),
    options: z
      .array(
        z
          .object({ name: CommandName, description: Description, type: z.enum(OPTION_TYPES).default('string'), required: z.boolean().default(false) })
          .strict(),
      )
      .max(25)
      .default([]),
  })
  .strict()
  .refine((c) => new Set(c.options.map((o) => o.name)).size === c.options.length, { message: 'Option names must be unique.' })
  // Discord: required options must come before optional ones.
  .refine((c) => c.options.findIndex((o) => !o.required) === -1 || c.options.slice(c.options.findIndex((o) => !o.required)).every((o) => !o.required), {
    message: 'Required options must come first.',
  });
export type CustomCommand = z.infer<typeof CustomCommand>;

/** Who may use a command: Discord role ids and channel ids. Empty = everyone / everywhere. */
export const AccessRule = z
  .object({ roles: z.array(Snowflake).max(25).default([]), channels: z.array(Snowflake).max(50).default([]) })
  .strict();
export type AccessRule = z.infer<typeof AccessRule>;
/** Per command name, plus "*" for every command without its own rule. */
export const Access = z
  .record(z.string().regex(/^(\*|[-_\p{Ll}\p{Lo}\p{N}]{1,32})$/u, 'Use a command name or "*".'), AccessRule)
  .refine((r) => Object.keys(r).length <= 60, { message: 'Too many access rules.' });
export type Access = z.infer<typeof Access>;

export const PutBotBody = z
  .object({
    applicationId: Snowflake,
    publicKey: z.string().regex(/^[0-9a-fA-F]{64}$/, 'The public key is 64 hex characters (General Information -> Public Key).'),
    /** Omit to keep the stored token; null to remove it. */
    botToken: z.string().trim().min(50).max(120).nullable().optional(),
    guildId: Snowflake.nullable().optional(),
    enabled: z.boolean().optional(),
    permissions: z.array(z.enum(GAME_KEY_PERMISSIONS)).max(GAME_KEY_PERMISSIONS.length).optional(),
    builtins: z.object({ image: z.boolean(), leaderboard: z.boolean(), rap: z.boolean() }).strict().optional(),
    commands: z.array(CustomCommand).max(MAX_CUSTOM_COMMANDS).optional(),
    access: Access.optional(),
    /** Seconds one person waits between two commands (0 = no wait). */
    cooldownSeconds: z.number().int().min(0).max(3600).optional(),
    /** Most commands one person can run per minute. */
    perMinute: z.number().int().min(1).max(120).optional(),
    /** 'auto' = each person's Discord language; or a fixed one. Re-register commands after changing it. */
    language: z.enum(LANGUAGES).optional(),
    /** Where players type an image code in this game, e.g. "Open Guild → Emblem → Image code". null clears it. */
    imageHelp: z.string().trim().max(300).nullable().optional(),
  })
  .strict();
export type PutBotBody = z.infer<typeof PutBotBody>;
