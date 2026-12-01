import { captionItemFromScriptCue } from "@hypit/caption-fine/authoring";
import { selectMediaSourceWindow, type MediaInterpretation } from "@hypit/media";
import { nleLinearTimeMapping, type NleMediaItem, type NlePictureLayout, type NleProcess } from "@hypit/nle";
import { gradeOperator, neutralGradeParameters } from "@hypit/picture-adjustments";
import {
  Component, Composition, Item, Media, Track, Transition, defineComposition, jsx, mediaItem,
  projectSourceInstant, projectSourceRange, seconds,
} from "@hypit/nle/authoring";
import {
  addExactTemporalValues as add, compareExactTemporalValues as compare, subtractExactTemporalValues as subtract,
  type ExactTemporalValue as Time,
} from "@hypit/temporal/algebra";
import type { ScriptDocument } from "@hypit/script";
import { bindScriptTiming, type ScriptTiming } from "@hypit/script/timing";
import type { TimedTranscript } from "@hypit/timed-transcript";
import { groups } from "./broll.js";
import { captionStyle, revealFlash, titleStyle } from "./look.js";
import { subjects, type Take } from "./takes.js";
import { captionVisibility, type Cue } from "./speech.js";

export const project = { id: "ranking-jensen", name: "Ranking the best person Jensen ever dated", rootComposition: "main" };
export const takes = subjects.map(({ take }) => take);
const zero = seconds("0"), frames = (n: number): Time => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });
const fill: NlePictureLayout = { x: 0, y: 0, width: 720, height: 1280, fit: "fill" };
const asset = (name: string) => ({ path: `media/${name}/${name}.media.json` });
const pictureEffect = (symbol: string) => ({ package: "@hypit/picture-effects", symbol });
const rankingComponent = (symbol: string) => ({ package: "@hypit-example/ranking-football-components", symbol });
const audioGain = { package: "@hypit/audio-effects", symbol: "gain" };
const hold = (duration: Time) => nleLinearTimeMapping(duration, zero, { numerator: 0, denominator: 1 });
const captionDocument = "ranking-jensen.caption";
const music = asset("bgm-thank-you"), revealSound = asset("ranking-reveal-sfx");
export const mediaInputs = [...new Set([
  ...subjects.flatMap(({ take }) => [asset(`aroll-${take}`).path, asset(`icon-${take}`).path]),
  ...groups.flatMap(group => group.shots.map(shot => shot.media)), music.path, revealSound.path,
])];

type MediaInputs = ReadonlyMap<string, MediaInterpretation>;
type Inputs = {
  readonly media: MediaInputs;
  readonly script: ScriptDocument;
  readonly transcripts: ReadonlyMap<Take, TimedTranscript>;
};
function mediaWindow(inputs: MediaInputs, path: string, member: "audio" | "picture", range?: { start?: Time; duration?: Time }) {
  const interpretation = inputs.get(path);
  if (!interpretation) throw new Error(`Jensen source is missing ${path}.`);
  return selectMediaSourceWindow(interpretation, { member, label: path, ...range });
}

function process(id: string, operator: NleProcess["operator"], value: Readonly<Record<string, unknown>>,
  controlTime: NleProcess["controlTime"]): NleProcess {
  return { id, operator, parameters: value, controlTime, enabled: true };
}

function motion(id: string, duration: Time, style: "pop" | "rise" | "wide" | "edge") {
  const entry = frames(style === "rise" ? 7 : 6);
  const exit = frames(4);
  const animation = (symbol: string, side: "start" | "end", values: Readonly<Record<string, number>>) => {
    const span = side === "start" ? entry : exit;
    return process(`${id}-${side === "start" ? "entry" : "exit"}-${symbol}`, pictureEffect(symbol), {
      ...values, ...(side === "start" ? { easing: "ease-out" } : { easing: "ease-in", finish: 75 }),
    }, { edge: side, duration: span, controlDuration: span });
  };
  return [
    process(`${id}-shadow`, pictureEffect("shadow"), { color: "#000000", opacity: 85, x: 0, y: 18, blur: 34 },
      nleLinearTimeMapping(duration)),
    animation("scale", "start", { from: style === "pop" ? 70 : style === "rise" ? 92 : 90, to: 100 }),
    ...(style === "rise" ? [animation("slide", "start", { fromX: 0, fromY: 80, toX: 0, toY: 0 })] : []),
    ...(style === "wide" || style === "edge" ? [] : [animation("fade", "start", { from: 0, to: 100 })]),
    style === "rise" ? animation("scale", "end", { from: 100, to: 94 }) : animation("fade", "end", { from: 100, to: 0 }),
  ];
}

function caption(take: Take, placement: NleMediaItem, cue: Cue) {
  const words = cue.units.reduce((count, unit) => count + unit.words.length, 0);
  const lines = Math.max(1, Math.ceil(words / captionStyle.maxWordsPerLine));
  const height = lines * captionStyle.typography.fontSizePx * captionStyle.typography.lineHeight;
  return captionItemFromScriptCue(cue, placement, {
    id: `${take}-captions:${captionDocument}:cue:${cue.id}`, documentId: captionDocument,
    picture: { layout: { x: 43, y: (1280 * 0.6) - height / 2, width: 634, height, fit: "contain" } },
    style: captionStyle, window: cue,
  });
}

export default defineComposition(({ media, script, transcripts }: Inputs) => {
  let end = zero;
  const shots = new Map<Take, NleMediaItem>();
  const speech = new Map<Take, { timing: ScriptTiming; cues: readonly Cue[] }>();
  for (const subject of subjects) {
    const id = `aroll-${subject.take}`;
    const source = asset(id);
    const window = mediaWindow(media, source.path, "audio");
    const cueScript = script.segments.get(subject.take), transcript = transcripts.get(subject.take);
    if (!cueScript || !transcript) throw new Error(`Jensen ${subject.take}: expected a script and aligned transcript.`);
    const timing = bindScriptTiming(cueScript, transcript, { window });
    speech.set(subject.take, { timing, cues: captionVisibility(timing.cues, window) });
    const placement = mediaItem({ id: `${id}-use`, name: `${subject.label} A-roll`, asset: source, at: end, duration: window.duration,
      picture: { layout: { ...fill, fit: "cover" } }, audio: {} });
    shots.set(subject.take, placement);
    end = add(end, window.duration);
  }
  const anchor = (take: Take, name: string) => {
    const instant = speech.get(take)!.timing.moment(name);
    return projectSourceInstant(instant, shots.get(take)!, `${take}:${name}`);
  };
  const entries = subjects.map(({ take, label, tier }) => {
    const ranked = speech.get(take)!.timing.selection("ranked");
    return { id: take, label, tier,
      window: projectSourceRange(ranked, shots.get(take)!, `${take}:ranked`) };
  });
  const boardAt = zero;
  const boardEntries = entries.map(({ id, tier, window }) => ({ id, tier,
    entrance: { kind: "pop", at: subtract(window.start, boardAt), duration: frames(8) }, exit: { kind: "none" },
  }));
  const brollLanes: NleMediaItem[][] = [];
  groups.forEach((group, groupIndex) => {
    const next = groups[groupIndex + 1];
    const groupEnd = next === undefined ? end : next.take === group.take
      ? anchor(next.take, next.shots[0]!.at) : shots.get(next.take)!.start;
    const items = group.shots.map((shot, index) => {
      const id = `broll-${group.id}-${shot.id}`;
      const at = anchor(group.take, shot.at);
      const following = group.shots[index + 1];
      const until = group.crossfadeFrames !== undefined && following !== undefined
        ? anchor(group.take, following.at) : groupEnd;
      const duration = subtract(until, at);
      const loop = shot.loop === undefined ? undefined : mediaWindow(media, shot.media, "picture", { duration: seconds(shot.loop) });
      const sourceTime = loop ? nleLinearTimeMapping(duration, loop.start, { numerator: 1, denominator: 1 },
        { start: loop.start, end: loop.end }) : hold(duration);
      return mediaItem({ id, name: `B-roll ${group.id}.${index + 1} · ${shot.id}`, asset: { path: shot.media }, at,
        duration, sourceTime, picture: { layout: shot.layout, processes: motion(id, duration, shot.motion) } });
    });
    // Keep transition partners together and place each arriving overlay above every overlapping earlier shot.
    for (const batch of group.crossfadeFrames === undefined ? items.map(item => [item]) : [items]) {
      const lane = brollLanes.findLastIndex(prior => prior.some(a => batch.some(b =>
        compare(a.start, add(b.start, b.duration)) < 0 && compare(b.start, add(a.start, a.duration)) < 0))) + 1;
      (brollLanes[lane] ??= []).push(...batch);
    }
  });

  const musicCut = seconds("37.4"), firstMusic = seconds("37.6"), secondMusic = subtract(end, musicCut), musicIn = seconds("49.9");
  const sample = seconds("1/48000"), adjustmentDuration = seconds("5");
  const gainPoint = (at: Time, gain: number) => ({ at, gain });
  const envelope = (id: string, duration: Time, keyframes: readonly ReturnType<typeof gainPoint>[]) => ({
    processes: [process(id, audioGain, { kind: "keyframes", keyframes, interpolation: { kind: "linear" } }, nleLinearTimeMapping(duration))],
  });
  const openingMusic = mediaWindow(media, music.path, "audio", { duration: firstMusic });
  const returnMusic = mediaWindow(media, music.path, "audio", { start: musicIn, duration: secondMusic });
  const soundDuration = mediaWindow(media, revealSound.path, "audio").duration, flashDuration = frames(9);

  return [
    <Composition id="main" name={project.name} width={fill.width} height={fill.height}>
      <Track id="performance" name="Jensen A-roll" kind="picture" role="picture">{[...shots.values()].map(value => <Item value={value} />)}</Track>
      <Track id="music-opening" name="Music bed · opening" kind="audio" role="audio">
        <Media id="thank-you-instrumental-opening" name="THANK YOU instrumental — opening" asset={music} at={zero} duration={openingMusic.duration}
          audio={envelope("thank-you-opening-envelope", firstMusic,
            [gainPoint(zero, 0.14), gainPoint(musicCut, 0.14), gainPoint(subtract(firstMusic, sample), 0)])} />
      </Track>
      <Track id="music-return" name="Music bed · return" kind="audio" role="audio">
        <Media id="thank-you-instrumental-return" name="THANK YOU instrumental — return" asset={music} at={musicCut} duration={returnMusic.duration}
          sourceTime={nleLinearTimeMapping(returnMusic.duration, returnMusic.start)} audio={envelope("thank-you-return-envelope", returnMusic.duration, [
            gainPoint(zero, 0), gainPoint({ ticks: "200000", timeBase: { numerator: 1, denominator: 1_000_000 } }, 0.14),
            gainPoint(subtract(secondMusic, seconds("0.6")), 0.14), gainPoint(subtract(secondMusic, sample), 0),
          ])} />
      </Track>
      <Track id="reveal-sfx" name="Tier reveal sound" kind="audio" role="audio">
        {entries.map(({ id, label, window }) => <Media id={`${id}-tier-reveal-sfx`} name={`${label} tier reveal`}
          asset={revealSound} at={window.start} duration={soundDuration} audio={{
            processes: [process(`${id}-tier-reveal-gain`, audioGain, { kind: "constant", gain: 0.2 }, nleLinearTimeMapping(soundDuration))],
          }} />)}
      </Track>
      <Track id="ranking" name="Date ranking board" kind="picture" role="picture">
        <Component id="jensen-date-tier-board" name="Jensen date tier list" at={boardAt} duration={subtract(end, boardAt)}
          component={rankingComponent("tier-board")} media={Object.fromEntries(boardEntries.map(({ id }) => [`subject.${id}`, asset(`icon-${id}`)]))}
          parameters={{ entries: boardEntries }} picture={{ layout: fill }} />
      </Track>
      {brollLanes.map((items, index) => <Track id={`broll-${index + 1}`} name={`B-roll ${index + 1}`}
        kind="picture" role="picture">{items.map(value => <Item value={value} />)}</Track>)}
      <Track id="programme-filters" name="滤镜轨道" kind="picture" role="filter">
        <Item value={{ kind: "adjust", id: "programme-warm-film", name: "淡暖胶片", enabled: true,
          start: zero, duration: end, controlTime: nleLinearTimeMapping(end), operator: pictureEffect("warm-film"),
          parameters: { strength: 1 },
        }} />
      </Track>
      <Track id="programme-adjustments" name="调节轨道" kind="picture" role="adjustment">
        <Item value={{ kind: "adjust", id: "programme-base-adjustment", name: "基础调节", enabled: true,
          start: zero, duration: adjustmentDuration, controlTime: nleLinearTimeMapping(adjustmentDuration),
          operator: gradeOperator, parameters: neutralGradeParameters(),
        }} />
      </Track>
      <Track id="title-background-track" name="Title background" kind="picture" role="shape">
        <Component id="jensen-title-background" name="Title background" at={zero} duration={end} sourceTime={hold(end)}
          component={{ package: "@hypit/picture-elements", symbol: "shape" }}
          parameters={{ kind: "rectangle", fill: { color: "#f4f2e8" } }}
          picture={{ layout: { ...fill, y: 74, height: 94 }, processes: [
            process("jensen-title-background-border", pictureEffect("border"),
              { color: "#000000", width: 2 }, nleLinearTimeMapping(end)),
          ] }}/>
      </Track>
      <Track id="title" name="Title" kind="picture" role="text">
        <Component id="jensen-ranking-title" name={project.name} at={zero} duration={end} sourceTime={hold(end)}
          component={{ package: "@hypit/text-fine", symbol: "fine" }} parameters={titleStyle}
          picture={{ layout: { x: 20, y: 79, width: 680, height: 86, fit: "contain" } }} />
      </Track>
      <Track id="captions" name="Captions" kind="picture" role="subtitle">
        {subjects.flatMap(({ take }) => speech.get(take)!.cues.map(cue => <Item value={caption(take, shots.get(take)!, cue)} />))}
      </Track>
      <Track id="reveal-flash" name="Tier reveal flash" kind="picture" role="effect">
        {entries.map(({ id, label, window }) => <Component id={`${id}-tier-reveal-flash`} name={`${label} full-frame reveal flash`}
          at={window.start} duration={flashDuration} component={rankingComponent("reveal-flash")} parameters={revealFlash}
          picture={{ layout: fill }} />)}
      </Track>
      {groups.filter(group => group.crossfadeFrames !== undefined).map(group => <Transition value={{
        id: `broll-${group.id}-crossfade`, outgoing: `broll-${group.id}-${group.shots[0]!.id}`, incoming: `broll-${group.id}-${group.shots[1]!.id}`,
        duration: frames(group.crossfadeFrames!), operator: pictureEffect("transition"), parameters: { kind: "cross-dissolve", easing: "ease-in-out" },
      }} />)}
    </Composition>,
  ];
});
