'use client';

/**
 * PBL v2 — Scenario settings dialog (SCENARIO ONLY).
 *
 * The one place a course author tunes the role-play premise: the scene
 * (setting / goal / rules / learner role), the character the Simulator voices
 * (name, persona, situation, boundaries, opening line, avatar), and the
 * per-beat `characterObjective` — the character's private in-scene motive for
 * each role-play beat. Until now every one of these fields was LLM-generated
 * by the planner's `set_scenario` tool with no editing surface at all; this
 * dialog closes that gap.
 *
 * Editing follows `PersonaEditor` in AgentRosterPanel: each field holds a
 * local draft that resyncs from the project prop when it changes externally
 * (but never while focused), committed independently on blur through an
 * immutable project clone. Registered draft readers are flushed on close —
 * Radix may remove a focused editor without delivering blur.
 *
 * The 蒸馏素材 sub-section distills a draft from pasted source material via
 * `POST /api/pbl/v2/character-distill` (see `runDistill` for the exact
 * payload). The result is previewed first — sample lines stay a reference and
 * are never auto-applied — and 填入草稿 commits the character fields + beat
 * objectives in one project write, leaving every field editable afterwards.
 * `beatObjectives[].beatIndex` indexes the flattened role-play beat list sent
 * with the request (roleplay milestones by `order`, their microtasks by
 * `order`) and maps back through that same order.
 *
 * Portal: the dialog renders into the OPENER's subtree (`portalContainer`)
 * instead of <body>. The PBL workspace frame is portaled into whatever element
 * is natively fullscreened — a <body> portal goes unpainted during native
 * fullscreen — and the default body portal also sits under the expanded
 * frame's `z-[120]`.
 *
 * Visual language mirrors scenario-briefing.tsx: dark slate/cyan cards,
 * `rounded-xl`, `border-border`. The dialog opens from the
 * always-dark workspace and the theme-neutral hero, so the surface carries its
 * own dark treatment rather than relying on host theme tokens.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import {
  ChevronDown,
  Drama,
  FlaskConical,
  Film,
  Loader2,
  Mic,
  Settings2,
  Sparkles,
  Target,
  X,
} from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils/cn';
import { useI18n } from '@/lib/hooks/use-i18n';
import { trimmedPBLText } from '@/lib/pbl/v2/readers';
import {
  readVoiceStability,
  writeVoiceStability,
  readInputDeviceId,
  writeInputDeviceId,
  readOutputDeviceId,
  writeOutputDeviceId,
} from '@/lib/pbl/v2/haru/use-haru-voice';
import {
  readRehearsalMode,
  writeRehearsalMode,
  type RehearsalMode,
} from '@/lib/pbl/v2/haru/use-rehearsal-prompter';
import type { PBLProjectV2, PBLScenarioCharacter, PBLScenarioConfig } from '@/lib/pbl/v2/types';

/** Same cap as `PERSONA_MAX` in AgentRosterPanel — the persona field is the
 *  longest free-text on the card and both editors feed the same Simulator. */
const PERSONA_MAX = 2000;

/** Optional fields store `undefined` instead of `''` so the briefing's
 *  presence guards and the readers keep working after a field is cleared. */
const optionalText = (value: string): string | undefined => (value === '' ? undefined : value);

/** Trimmed text for outgoing payloads; empty becomes `undefined` so
 *  `JSON.stringify` drops the key (every contract field is optional). */
const optionalTrimmed = (value: string | undefined): string | undefined => {
  const text = trimmedPBLText(value);
  return text === '' ? undefined : text;
};

// ─── Draft patches ───────────────────────────────────────────────────────────

type DraftPatch =
  | { kind: 'scenario'; patch: Partial<PBLScenarioConfig> }
  | { kind: 'character'; patch: Partial<PBLScenarioCharacter> }
  | {
      kind: 'beat';
      milestoneId: string;
      microtaskId: string;
      patch: { characterObjective?: string };
    };

type RegisterDraft = (key: string, read: () => DraftPatch | null) => () => void;

// ─── Draft field ──────────────────────────────────────────────────────────────

const FIELD_CONTROL_CLASS =
  'w-full min-w-0 rounded-[10px] border border-border bg-slate-950/50 px-3 py-2 text-[12.5px] leading-relaxed text-foreground/90 outline-none transition-colors placeholder:text-slate-500 focus:border-cyan-300/40 focus:ring-1 focus:ring-cyan-300/20';

interface DraftFieldProps {
  readonly draftKey: string;
  readonly label: string;
  readonly value: string;
  /** Builds the (normalized) project patch for a candidate value. */
  readonly makePatch: (next: string) => DraftPatch;
  readonly onCommit: (patch: DraftPatch) => void;
  readonly registerDraft: RegisterDraft;
  readonly multiline?: boolean;
  readonly rows?: number;
  readonly maxLength?: number;
  readonly placeholder?: string;
  readonly hint?: string;
}

function DraftField({
  draftKey,
  label,
  value,
  makePatch,
  onCommit,
  registerDraft,
  multiline = false,
  rows = 3,
  maxLength,
  placeholder,
  hint,
}: DraftFieldProps) {
  const [prevValue, setPrevValue] = useState(value);
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  // Sync draft when value changes externally (e.g. a distill fill or another
  // writer), but only when not focused — avoids clobbering in-progress typing.
  // Render-time state update: React re-renders immediately before painting.
  if (prevValue !== value && !focused) {
    setPrevValue(value);
    setDraft(value);
  }

  // The caller's `makePatch` is an inline arrow and changes identity every
  // render; mirror the latest one into a ref (in an effect — the lint rule
  // forbids render-phase ref writes) so the registered draft reader stays
  // stable across re-registrations. Every read happens in a handler or an
  // effect, i.e. after the commit that runs this updater.
  const makePatchRef = useRef(makePatch);
  useEffect(() => {
    makePatchRef.current = makePatch;
  });

  const handleChange = (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setDraft(maxLength != null ? event.target.value.slice(0, maxLength) : event.target.value);
  };

  const handleBlur = useCallback(() => {
    setFocused(false);
    if (draft !== value) onCommit(makePatchRef.current(draft));
  }, [draft, value, onCommit]);

  const readDraft = useCallback(
    (): DraftPatch | null => (draft !== value ? makePatchRef.current(draft) : null),
    [draft, value],
  );
  useEffect(() => registerDraft(draftKey, readDraft), [draftKey, readDraft, registerDraft]);

  const fieldId = `scenario-settings-${draftKey}`;
  const sharedProps = {
    id: fieldId,
    value: draft,
    onChange: handleChange,
    onFocus: () => setFocused(true),
    onBlur: handleBlur,
    placeholder,
    maxLength,
  };

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label
        htmlFor={fieldId}
        className="text-[11.5px] font-semibold tracking-[0.01em] text-foreground/80"
      >
        {label}
      </label>
      {multiline ? (
        <textarea {...sharedProps} rows={rows} className={cn(FIELD_CONTROL_CLASS, 'resize-none')} />
      ) : (
        <input {...sharedProps} type="text" className={FIELD_CONTROL_CLASS} />
      )}
      {hint && <span className="text-[10.5px] leading-snug text-foreground/55/80">{hint}</span>}
      {multiline && maxLength != null && (
        <span className="self-end text-[10px] text-foreground/55/70">
          {draft.length} / {maxLength}
        </span>
      )}
    </div>
  );
}

// ─── Section chrome ───────────────────────────────────────────────────────────

function SettingsSection({
  icon,
  label,
  hint,
  children,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-muted/50 p-4 shadow-[0_12px_30px_rgba(6,16,34,0.20)]">
      <div className="mb-2.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-foreground/80">
        {icon}
        <span>{label}</span>
      </div>
      {hint && <p className="mb-3 text-[11px] leading-snug text-foreground/55">{hint}</p>}
      {children}
    </section>
  );
}

// ─── Distill ──────────────────────────────────────────────────────────────────

interface DistillCharacter {
  readonly name: string;
  readonly persona: string;
  readonly situation: string;
  readonly boundaries?: string;
  readonly openingLine?: string;
}

interface DistillResult {
  readonly character: DistillCharacter;
  readonly sampleLines?: string[];
  readonly beatObjectives?: ReadonlyArray<{
    readonly beatIndex: number;
    readonly characterObjective: string;
  }>;
  readonly notes?: string;
}

/** 200 → `{ success: true, character, sampleLines?, beatObjectives?, notes? }`;
 *  4xx → `{ success: false, errorCode, error, details? }`. One union keeps the
 *  narrowing in `runDistill` readable. */
type DistillResponse = Partial<DistillResult> & {
  readonly success?: boolean;
  readonly errorCode?: string;
  readonly error?: string;
  readonly details?: string;
};

type DistillState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: string; readonly details?: string }
  | { readonly status: 'ready'; readonly result: DistillResult };

function DistillPreview({
  result,
  beatTitles,
  onApply,
}: {
  readonly result: DistillResult;
  readonly beatTitles: readonly string[];
  readonly onApply: (result: DistillResult) => void;
}) {
  const { t } = useI18n();
  const character = result.character;
  const rows: Array<[string, string]> = [
    [t('pbl.v2.settings.characterNameLabel'), character.name],
    [t('pbl.v2.settings.personaLabel'), character.persona],
    [t('pbl.v2.settings.situationLabel'), character.situation],
  ];
  if (character.boundaries) {
    rows.push([t('pbl.v2.settings.boundariesLabel'), character.boundaries]);
  }
  if (character.openingLine) {
    rows.push([t('pbl.v2.settings.openingLineLabel'), character.openingLine]);
  }
  const sampleLines = result.sampleLines ?? [];
  const beatObjectives = result.beatObjectives ?? [];

  return (
    <div className="space-y-3 rounded-lg border border-border bg-slate-900/40 p-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-foreground/80">
          {t('pbl.v2.settings.distillPreviewTitle')}
        </span>
        <button
          type="button"
          onClick={() => onApply(result)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-violet-300/35 bg-violet-500/15 px-3 py-1.5 text-[12px] font-semibold text-foreground/90 transition-colors hover:bg-violet-500/25"
        >
          <Sparkles className="h-3.5 w-3.5" />
          {t('pbl.v2.settings.distillApply')}
        </button>
      </div>
      <dl className="space-y-2">
        {rows.map(([label, text]) => (
          <div key={label}>
            <dt className="text-[10.5px] font-semibold text-foreground/55">{label}</dt>
            <dd className="whitespace-pre-wrap text-[12px] leading-relaxed text-foreground/90">
              {text}
            </dd>
          </div>
        ))}
      </dl>
      {sampleLines.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-foreground/80">
              {t('pbl.v2.settings.distillSampleLines')}
            </span>
            <span className="text-[10px] text-foreground/55/80">
              {t('pbl.v2.settings.distillSampleLinesHint')}
            </span>
          </div>
          <ul className="space-y-1">
            {sampleLines.map((line, index) => (
              <li
                key={index}
                className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-slate-300"
              >
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}
      {beatObjectives.length > 0 && (
        <div className="space-y-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-foreground/80">
            {t('pbl.v2.settings.distillBeatObjectives')}
          </span>
          <ul className="space-y-1">
            {beatObjectives.map((suggestion) => (
              <li
                key={suggestion.beatIndex}
                className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5"
              >
                <span
                  className="block truncate text-[10.5px] text-foreground/55"
                  title={beatTitles[suggestion.beatIndex]}
                >
                  {beatTitles[suggestion.beatIndex]}
                </span>
                <span className="block text-[11.5px] leading-relaxed text-slate-300">
                  {suggestion.characterObjective}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {result.notes && (
        <p className="text-[11px] leading-snug text-foreground/55">
          <span className="font-semibold">{t('pbl.v2.settings.distillNotes')}: </span>
          {result.notes}
        </p>
      )}
    </div>
  );
}

// ─── Dialog ───────────────────────────────────────────────────────────────────

interface Props {
  readonly open: boolean;
  readonly project: PBLProjectV2;
  readonly onProjectChange: (next: PBLProjectV2) => void;
  readonly onClose: () => void;
  /**
   * Portal target kept INSIDE the opener's subtree (its root element) — see
   * the header note. Absent → the default <body> portal.
   */
  readonly portalContainer?: HTMLElement | null;
}

export function ScenarioSettingsDialog({
  open,
  project,
  onProjectChange,
  onClose,
  portalContainer,
}: Props) {
  const { t } = useI18n();

  const [distillOpen, setDistillOpen] = useState(false);
  const [voiceStable, setVoiceStable] = useState(readVoiceStability);
  const [rehearsalMode, setRehearsalMode] = useState<RehearsalMode>(readRehearsalMode);
  const [inputDeviceId, setInputDeviceId] = useState(readInputDeviceId);
  const [outputDeviceId, setOutputDeviceId] = useState(readOutputDeviceId);
  // 设备枚举现查:标签需要麦克风权限已给过(开过一次语音对练就有)。
  const [inputDevices, setInputDevices] = useState<ReadonlyArray<MediaDeviceInfo>>([]);
  const [outputDevices, setOutputDevices] = useState<ReadonlyArray<MediaDeviceInfo>>([]);
  const [deviceListEmpty, setDeviceListEmpty] = useState(false);
  const [sourceMaterial, setSourceMaterial] = useState('');

  // 弹窗打开时现查设备枚举:浏览器只在麦克风权限已给过时才报设备
  // 标签,所以列表全无名时提示先去开一次语音对练。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void navigator.mediaDevices
      ?.enumerateDevices?.()
      .then((devices) => {
        if (cancelled) return;
        const inputs = devices.filter((device) => device.kind === 'audioinput');
        const outputs = devices.filter((device) => device.kind === 'audiooutput');
        setInputDevices(inputs);
        setOutputDevices(outputs);
        setDeviceListEmpty(inputs.length === 0 || inputs.every((device) => !device.label));
      })
      .catch(() => {
        if (!cancelled) setDeviceListEmpty(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  const [distill, setDistill] = useState<DistillState>({ status: 'idle' });

  const draftReaders = useRef(new Map<string, () => DraftPatch | null>());
  const registerDraft = useCallback<RegisterDraft>((key, read) => {
    draftReaders.current.set(key, read);
    return () => {
      draftReaders.current.delete(key);
    };
  }, []);

  // Role-play acts (milestones) with their beats (microtasks), in document
  // order. The flattened beat list is what the distill request sends and what
  // `beatObjectives[].beatIndex` maps back through — one order, both ways.
  const roleplayActs = useMemo(() => {
    return (project.milestones ?? [])
      .filter((milestone) => milestone.scenarioStage === 'roleplay')
      .sort((a, b) => a.order - b.order)
      .map((milestone) => ({
        milestoneId: milestone.id,
        milestoneTitle: milestone.title,
        beats: (milestone.microtasks ?? [])
          .slice()
          .sort((a, b) => a.order - b.order)
          .map((microtask) => ({
            microtaskId: microtask.id,
            title: microtask.title,
            description: microtask.description,
            characterObjective: microtask.characterObjective ?? '',
          })),
      }));
  }, [project.milestones]);

  const flatBeats = useMemo(
    () =>
      roleplayActs.flatMap((act) =>
        act.beats.map((beat) => ({ ...beat, milestoneId: act.milestoneId })),
      ),
    [roleplayActs],
  );

  const scenario = project.scenario;

  /** Apply one field's patch to the CURRENT project through a single write. */
  const commitPatch = (patch: DraftPatch) => {
    const base = project;
    const scenarioNow = base.scenario;
    if (!scenarioNow) return;
    if (patch.kind === 'scenario') {
      onProjectChange({ ...base, scenario: { ...scenarioNow, ...patch.patch } });
      return;
    }
    if (patch.kind === 'character') {
      const characters = scenarioNow.characters ?? [];
      const nextCharacters =
        characters.length > 0
          ? characters.map((character, index) =>
              index === 0 ? { ...character, ...patch.patch } : character,
            )
          : [{ id: 'character-0', name: '', persona: '', ...patch.patch }];
      onProjectChange({ ...base, scenario: { ...scenarioNow, characters: nextCharacters } });
      return;
    }
    const milestones = base.milestones.map((milestone) =>
      milestone.id !== patch.milestoneId
        ? milestone
        : {
            ...milestone,
            microtasks: milestone.microtasks.map((microtask) =>
              microtask.id !== patch.microtaskId ? microtask : { ...microtask, ...patch.patch },
            ),
          },
    );
    onProjectChange({ ...base, milestones });
  };

  /** Merge EVERY still-dirty registered draft into one write. Only a focused
   *  field can be dirty at close time (blur commits), but this stays general. */
  const flushDrafts = () => {
    const base = project;
    const scenarioNow = base.scenario;
    if (!scenarioNow) return;
    let nextScenario: PBLScenarioConfig = scenarioNow;
    let nextCharacters = scenarioNow.characters ?? [];
    let nextMilestones = base.milestones;
    let dirty = false;
    for (const read of draftReaders.current.values()) {
      const patch = read();
      if (!patch) continue;
      dirty = true;
      if (patch.kind === 'scenario') {
        nextScenario = { ...nextScenario, ...patch.patch };
      } else if (patch.kind === 'character') {
        nextCharacters =
          nextCharacters.length > 0
            ? nextCharacters.map((character, index) =>
                index === 0 ? { ...character, ...patch.patch } : character,
              )
            : [{ id: 'character-0', name: '', persona: '', ...patch.patch }];
      } else {
        nextMilestones = nextMilestones.map((milestone) =>
          milestone.id !== patch.milestoneId
            ? milestone
            : {
                ...milestone,
                microtasks: milestone.microtasks.map((microtask) =>
                  microtask.id !== patch.microtaskId ? microtask : { ...microtask, ...patch.patch },
                ),
              },
        );
      }
    }
    if (!dirty) return;
    onProjectChange({
      ...base,
      scenario: { ...nextScenario, characters: nextCharacters },
      milestones: nextMilestones,
    });
  };

  // Radix may remove a focused editor without delivering blur, and the dialog
  // content unmounts on close — flush whatever is still dirty. The ref keeps
  // the [open] cleanup from stale-closing the per-render closure; the updater
  // effect keeps it fresh after every commit, and a double flush on close is
  // idempotent (same values against the same base).
  const flushRef = useRef(flushDrafts);
  useEffect(() => {
    flushRef.current = flushDrafts;
  });
  useEffect(() => {
    if (!open) return;
    return () => flushRef.current();
  }, [open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      flushDrafts();
      onClose();
    }
  };

  const runDistill = async () => {
    const material = sourceMaterial.trim();
    if (!material || distill.status === 'loading') return;
    setDistill({ status: 'loading' });
    const scenarioNow = project.scenario;
    const characterNow = scenarioNow?.characters?.[0];
    try {
      const response = await fetch('/api/pbl/v2/character-distill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceMaterial: material,
          ...(project.language ? { language: project.language } : {}),
          scenario: scenarioNow
            ? {
                setting: optionalTrimmed(scenarioNow.setting),
                goal: optionalTrimmed(scenarioNow.goal),
                rules: optionalTrimmed(scenarioNow.rules),
                learnerRole: optionalTrimmed(scenarioNow.learnerRole),
              }
            : undefined,
          character: characterNow
            ? {
                name: optionalTrimmed(characterNow.name),
                persona: optionalTrimmed(characterNow.persona),
                situation: optionalTrimmed(characterNow.situation),
                boundaries: optionalTrimmed(characterNow.boundaries),
                openingLine: optionalTrimmed(characterNow.openingLine),
              }
            : undefined,
          beats: flatBeats.map((beat) => {
            const description = optionalTrimmed(beat.description);
            const objective = optionalTrimmed(beat.characterObjective);
            return {
              title: trimmedPBLText(beat.title),
              ...(description ? { description } : {}),
              ...(objective ? { characterObjective: objective } : {}),
            };
          }),
        }),
      });
      const data = (await response.json().catch(() => null)) as DistillResponse | null;
      if (!response.ok || !data || data.success !== true || !data.character) {
        setDistill({
          status: 'error',
          error: data?.error || t('pbl.v2.settings.distillRequestFailed'),
          ...(data?.details ? { details: data.details } : {}),
        });
        return;
      }
      setDistill({
        status: 'ready',
        result: {
          character: data.character,
          ...(data.sampleLines ? { sampleLines: data.sampleLines } : {}),
          ...(data.beatObjectives ? { beatObjectives: data.beatObjectives } : {}),
          ...(data.notes ? { notes: data.notes } : {}),
        },
      });
    } catch {
      setDistill({ status: 'error', error: t('pbl.v2.settings.distillRequestFailed') });
    }
  };

  const applyDistill = (result: DistillResult) => {
    const base = project;
    const scenarioNow = base.scenario;
    if (!scenarioNow) return;
    const character = result.character;
    // name / persona / situation are required in a success response; the two
    // optional fields apply only when present, and '' normalizes to undefined
    // like every other optional field in this dialog.
    const characterPatch: Partial<PBLScenarioCharacter> = {
      name: character.name,
      persona: character.persona,
    };
    if (character.situation !== undefined) {
      characterPatch.situation = character.situation || undefined;
    }
    if (character.boundaries !== undefined) {
      characterPatch.boundaries = character.boundaries || undefined;
    }
    if (character.openingLine !== undefined) {
      characterPatch.openingLine = character.openingLine || undefined;
    }
    const characters = scenarioNow.characters ?? [];
    const nextCharacters =
      characters.length > 0
        ? characters.map((entry, index) => (index === 0 ? { ...entry, ...characterPatch } : entry))
        : [{ id: 'character-0', name: '', persona: '', ...characterPatch }];

    // An empty suggestion leaves the existing objective alone rather than
    // clearing it — filling in is never destructive by accident.
    let nextMilestones = base.milestones;
    for (const suggestion of result.beatObjectives ?? []) {
      const beat = flatBeats[suggestion.beatIndex];
      if (!beat || !suggestion.characterObjective) continue;
      nextMilestones = nextMilestones.map((milestone) =>
        milestone.id !== beat.milestoneId
          ? milestone
          : {
              ...milestone,
              microtasks: milestone.microtasks.map((microtask) =>
                microtask.id !== beat.microtaskId
                  ? microtask
                  : { ...microtask, characterObjective: suggestion.characterObjective },
              ),
            },
      );
    }

    onProjectChange({
      ...base,
      scenario: { ...scenarioNow, characters: nextCharacters },
      milestones: nextMilestones,
    });
  };

  // Renders nothing for non-scenario projects — after all hooks, so the hook
  // order stays stable across scenario / non-scenario renders.
  if (!scenario) return null;

  const character = scenario.characters?.[0];
  const busy = distill.status === 'loading';

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid="scenario-settings-dialog"
        showCloseButton={false}
        container={portalContainer}
        overlayClassName="bg-slate-950/55 backdrop-blur-sm"
        className="w-full max-w-[calc(100vw-2rem)] gap-0 overflow-hidden bg-slate-900 p-0 text-foreground/90 shadow-[0_30px_80px_rgba(2,8,23,0.55)] ring-1 ring-cyan-100/[0.14] sm:max-w-[620px]"
      >
        <DialogTitle className="sr-only">{t('pbl.v2.settings.dialogTitle')}</DialogTitle>
        <div className="flex max-h-[min(80vh,760px)] min-h-0 w-full min-w-0 flex-col">
          <header className="flex min-w-0 items-center justify-between gap-3 border-b border-border bg-slate-900/60 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-cyan-200/25 bg-foreground/[0.08] text-foreground/90">
                <Settings2 className="h-3.5 w-3.5" />
              </span>
              <h3 className="truncate text-sm font-semibold text-foreground/90">
                {t('pbl.v2.settings.dialogTitle')}
              </h3>
            </div>
            <DialogClose
              data-testid="scenario-settings-dialog-close"
              aria-label={t('common.close')}
              title={t('common.close')}
              className="grid size-7 shrink-0 place-items-center rounded-md text-foreground/55 transition-colors hover:bg-foreground/[0.08] hover:text-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-300/40"
            >
              <X className="size-4" />
            </DialogClose>
          </header>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            {/* 场景设置 */}
            <SettingsSection
              icon={<Film className="h-3 w-3" />}
              label={t('pbl.v2.settings.sceneSectionTitle')}
            >
              <div className="space-y-3">
                <DraftField
                  draftKey="scenario.setting"
                  label={t('pbl.v2.settings.settingLabel')}
                  value={scenario.setting ?? ''}
                  makePatch={(next) => ({ kind: 'scenario', patch: { setting: next } })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={4}
                  placeholder={t('pbl.v2.settings.settingPlaceholder')}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <DraftField
                    draftKey="scenario.goal"
                    label={t('pbl.v2.settings.goalLabel')}
                    value={scenario.goal ?? ''}
                    makePatch={(next) => ({
                      kind: 'scenario',
                      patch: { goal: optionalText(next) },
                    })}
                    onCommit={commitPatch}
                    registerDraft={registerDraft}
                    multiline
                    rows={3}
                    placeholder={t('pbl.v2.settings.goalPlaceholder')}
                  />
                  <DraftField
                    draftKey="scenario.rules"
                    label={t('pbl.v2.settings.rulesLabel')}
                    value={scenario.rules ?? ''}
                    makePatch={(next) => ({
                      kind: 'scenario',
                      patch: { rules: optionalText(next) },
                    })}
                    onCommit={commitPatch}
                    registerDraft={registerDraft}
                    multiline
                    rows={3}
                    placeholder={t('pbl.v2.settings.rulesPlaceholder')}
                  />
                </div>
                <DraftField
                  draftKey="scenario.learnerRole"
                  label={t('pbl.v2.settings.learnerRoleLabel')}
                  value={scenario.learnerRole ?? ''}
                  makePatch={(next) => ({
                    kind: 'scenario',
                    patch: { learnerRole: optionalText(next) },
                  })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={3}
                  placeholder={t('pbl.v2.settings.learnerRolePlaceholder')}
                />
              </div>
            </SettingsSection>

            {/* 角色设定 — characters[0], the one the Simulator voices */}
            <SettingsSection
              icon={<Drama className="h-3 w-3" />}
              label={t('pbl.v2.settings.characterSectionTitle')}
            >
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <DraftField
                    draftKey="character.name"
                    label={t('pbl.v2.settings.characterNameLabel')}
                    value={character?.name ?? ''}
                    makePatch={(next) => ({ kind: 'character', patch: { name: next } })}
                    onCommit={commitPatch}
                    registerDraft={registerDraft}
                    placeholder={t('pbl.v2.settings.characterNamePlaceholder')}
                  />
                  <DraftField
                    draftKey="character.avatar"
                    label={t('pbl.v2.settings.avatarLabel')}
                    value={character?.avatar ?? ''}
                    makePatch={(next) => ({
                      kind: 'character',
                      patch: { avatar: optionalText(next) },
                    })}
                    onCommit={commitPatch}
                    registerDraft={registerDraft}
                    placeholder={t('pbl.v2.settings.avatarPlaceholder')}
                    hint={t('pbl.v2.settings.avatarHint')}
                  />
                </div>
                <DraftField
                  draftKey="character.persona"
                  label={t('pbl.v2.settings.personaLabel')}
                  value={character?.persona ?? ''}
                  makePatch={(next) => ({ kind: 'character', patch: { persona: next } })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={5}
                  maxLength={PERSONA_MAX}
                  placeholder={t('pbl.v2.settings.personaPlaceholder')}
                />
                <DraftField
                  draftKey="character.situation"
                  label={t('pbl.v2.settings.situationLabel')}
                  value={character?.situation ?? ''}
                  makePatch={(next) => ({
                    kind: 'character',
                    patch: { situation: optionalText(next) },
                  })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={3}
                  placeholder={t('pbl.v2.settings.situationPlaceholder')}
                />
                <DraftField
                  draftKey="character.boundaries"
                  label={t('pbl.v2.settings.boundariesLabel')}
                  value={character?.boundaries ?? ''}
                  makePatch={(next) => ({
                    kind: 'character',
                    patch: { boundaries: optionalText(next) },
                  })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={3}
                  placeholder={t('pbl.v2.settings.boundariesPlaceholder')}
                />
                <DraftField
                  draftKey="character.openingLine"
                  label={t('pbl.v2.settings.openingLineLabel')}
                  value={character?.openingLine ?? ''}
                  makePatch={(next) => ({
                    kind: 'character',
                    patch: { openingLine: optionalText(next) },
                  })}
                  onCommit={commitPatch}
                  registerDraft={registerDraft}
                  multiline
                  rows={2}
                  placeholder={t('pbl.v2.settings.openingLinePlaceholder')}
                />
              </div>
            </SettingsSection>

            {/* 语音演绎 — Haru 声线稳定开关:浏览器本地偏好,不进课程数据 */}
            <SettingsSection
              icon={<Mic className="h-3 w-3" />}
              label={t('pbl.v2.settings.voiceSectionTitle')}
              hint={t('pbl.v2.settings.voiceSectionHint')}
            >
              <label className="flex cursor-pointer items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={voiceStable}
                  onChange={(event) => {
                    setVoiceStable(event.target.checked);
                    writeVoiceStability(event.target.checked);
                  }}
                  className="mt-0.5 size-4 accent-cyan-400"
                />
                <span className="min-w-0">
                  <span className="block text-[13px] text-foreground/90">
                    {t('pbl.v2.settings.voiceStabilityLabel')}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-foreground/55">
                    {t('pbl.v2.settings.voiceStabilityHint')}
                  </span>
                </span>
              </label>

              {/* 排练模式三档选择器:语音会话进行中生效 */}
              <div className="mt-3.5 border-t border-border pt-3">
                <span className="block text-[13px] text-foreground/90">
                  {t('pbl.v2.settings.rehearsalLabel')}
                </span>
                <div
                  role="radiogroup"
                  aria-label={t('pbl.v2.settings.rehearsalLabel')}
                  className="mt-2 flex gap-1.5"
                >
                  {(['off', 'cue', 'script'] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={rehearsalMode === option}
                      onClick={() => {
                        setRehearsalMode(option);
                        writeRehearsalMode(option);
                      }}
                      className={cn(
                        'flex-1 rounded-md px-2 py-1.5 text-[12px] transition-colors',
                        rehearsalMode === option
                          ? 'bg-violet-500/25 text-foreground/90 ring-1 ring-violet-400/40'
                          : 'bg-foreground/[0.04] text-foreground/55 hover:bg-foreground/[0.08] hover:text-foreground/90',
                      )}
                    >
                      {t(
                        `pbl.v2.settings.rehearsal${option.charAt(0).toUpperCase()}${option.slice(1)}`,
                      )}
                    </button>
                  ))}
                </div>
                <span className="mt-1.5 block text-[11px] leading-snug text-foreground/55">
                  {t('pbl.v2.settings.rehearsalHint')}
                </span>
              </div>

              {/* 输入/输出设备选择:枚举现查,选中的存 localStorage,
                  下次开会话生效 */}
              <div className="mt-3.5 border-t border-border pt-3">
                <span className="block text-[13px] text-foreground/90">
                  {t('pbl.v2.settings.devicesLabel')}
                </span>
                <div className="mt-2 grid gap-2.5 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-foreground/55">
                      {t('pbl.v2.settings.inputDeviceLabel')}
                    </span>
                    <select
                      value={inputDeviceId ?? ''}
                      onChange={(event) => {
                        setInputDeviceId(event.target.value || undefined);
                        writeInputDeviceId(event.target.value || undefined);
                      }}
                      className="w-full rounded-md border border-border bg-popover px-2 py-1.5 text-[12px] text-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-300/40"
                    >
                      <option value="">{t('pbl.v2.settings.deviceDefault')}</option>
                      {inputDevices.map((device) => (
                        <option key={device.deviceId} value={device.deviceId}>
                          {device.label || t('pbl.v2.settings.deviceUnnamed')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] text-foreground/55">
                      {t('pbl.v2.settings.outputDeviceLabel')}
                    </span>
                    <select
                      value={outputDeviceId ?? ''}
                      onChange={(event) => {
                        setOutputDeviceId(event.target.value || undefined);
                        writeOutputDeviceId(event.target.value || undefined);
                      }}
                      className="w-full rounded-md border border-border bg-popover px-2 py-1.5 text-[12px] text-foreground/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-300/40"
                    >
                      <option value="">{t('pbl.v2.settings.deviceDefault')}</option>
                      {outputDevices.map((device) => (
                        <option key={device.deviceId} value={device.deviceId}>
                          {device.label || t('pbl.v2.settings.deviceUnnamed')}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <span className="mt-1.5 block text-[11px] leading-snug text-foreground/55">
                  {deviceListEmpty
                    ? t('pbl.v2.settings.devicePermissionHint')
                    : t('pbl.v2.settings.devicesHint')}
                </span>
              </div>
            </SettingsSection>

            {/* 分幕目标 — one editable objective per role-play beat */}
            <SettingsSection
              icon={<Target className="h-3 w-3" />}
              label={t('pbl.v2.settings.beatsSectionTitle')}
              hint={t('pbl.v2.settings.beatsIntro')}
            >
              {roleplayActs.length === 0 ? (
                <p className="text-[11px] leading-snug text-foreground/55">
                  {t('pbl.v2.settings.beatsEmpty')}
                </p>
              ) : (
                <div className="space-y-3">
                  {roleplayActs.map((act, actIndex) => (
                    <div key={act.milestoneId} className="space-y-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded-full border border-violet-200/25 bg-violet-100/[0.08] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-foreground/90">
                          {t('pbl.v2.settings.actLabel', { index: actIndex + 1 })}
                        </span>
                        <span
                          className="min-w-0 truncate text-[12px] font-semibold text-foreground/90"
                          title={act.milestoneTitle}
                        >
                          {act.milestoneTitle}
                        </span>
                      </div>
                      <div className="space-y-2 border-l border-border pl-3">
                        {act.beats.map((beat) => (
                          <div
                            key={beat.microtaskId}
                            className="rounded-lg border border-border bg-muted/40 p-2.5"
                          >
                            <p
                              className="mb-1.5 truncate text-[11px] font-medium text-slate-300"
                              title={beat.title}
                            >
                              {beat.title}
                            </p>
                            <DraftField
                              draftKey={`beat.${beat.microtaskId}`}
                              label={t('pbl.v2.settings.beatObjectiveLabel')}
                              value={beat.characterObjective}
                              makePatch={(next) => ({
                                kind: 'beat',
                                milestoneId: act.milestoneId,
                                microtaskId: beat.microtaskId,
                                patch: { characterObjective: optionalText(next) },
                              })}
                              onCommit={commitPatch}
                              registerDraft={registerDraft}
                              multiline
                              rows={2}
                              placeholder={t('pbl.v2.settings.beatObjectivePlaceholder')}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </SettingsSection>

            {/* 蒸馏素材 — collapsible sub-flow */}
            <section className="overflow-hidden rounded-xl border border-border bg-muted/50 shadow-[0_12px_30px_rgba(6,16,34,0.20)]">
              <button
                type="button"
                onClick={() => setDistillOpen((value) => !value)}
                aria-expanded={distillOpen}
                className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-300/40"
              >
                <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-foreground/80">
                  <FlaskConical className="h-3 w-3" />
                  {t('pbl.v2.settings.distillSectionTitle')}
                </span>
                <ChevronDown
                  className={cn(
                    'h-4 w-4 shrink-0 text-foreground/55 transition-transform',
                    distillOpen && 'rotate-180',
                  )}
                />
              </button>
              {distillOpen && (
                <div className="space-y-3 border-t border-border p-4">
                  <p className="text-[11px] leading-snug text-foreground/55">
                    {t('pbl.v2.settings.distillIntro')}
                  </p>
                  <label
                    htmlFor="scenario-settings-source-material"
                    className="text-[11.5px] font-semibold tracking-[0.01em] text-foreground/80"
                  >
                    {t('pbl.v2.settings.sourceMaterialLabel')}
                  </label>
                  <textarea
                    id="scenario-settings-source-material"
                    rows={6}
                    value={sourceMaterial}
                    onChange={(event) => setSourceMaterial(event.target.value)}
                    placeholder={t('pbl.v2.settings.sourceMaterialPlaceholder')}
                    className={cn(FIELD_CONTROL_CLASS, 'resize-none')}
                  />
                  <div>
                    <button
                      type="button"
                      onClick={() => void runDistill()}
                      disabled={busy || !sourceMaterial.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-300/30 bg-cyan-400/10 px-3 py-1.5 text-[12px] font-semibold text-foreground transition-colors hover:bg-cyan-400/20 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      {busy ? t('pbl.v2.settings.distillRunning') : t('pbl.v2.settings.distillRun')}
                    </button>
                  </div>
                  {distill.status === 'error' && (
                    <div className="rounded-lg border border-rose-300/25 bg-rose-500/10 px-3 py-2">
                      <p className="text-[11.5px] leading-snug text-rose-200">{distill.error}</p>
                      {distill.details && (
                        <p className="mt-0.5 text-[10.5px] leading-snug text-rose-200/70">
                          {distill.details}
                        </p>
                      )}
                    </div>
                  )}
                  {distill.status === 'ready' && (
                    <DistillPreview
                      result={distill.result}
                      beatTitles={flatBeats.map((beat) => beat.title)}
                      onApply={applyDistill}
                    />
                  )}
                </div>
              )}
            </section>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
