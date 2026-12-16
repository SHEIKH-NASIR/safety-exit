import { getBackendApiCandidateUrls } from "../emergency/incidentService";

export interface AiBuildingInfo {
  id: string;
  name: string;
  shortName: string;
  floors: { id: string; name: string }[];
  defaultStartSpaceId?: string;
  defaultEndTargetId?: string;
}

export interface AiSpaceInfo {
  id: string;
  name: string;
  floorId: string;
  buildingId: string;
}

export interface AiVenueSnapshot {
  buildings: AiBuildingInfo[];
  spaces: AiSpaceInfo[];
  professors: Record<string, string>;
  state: {
    focusedBuildingId: string;
    focusedFloorId: string;
    focusedSpaceId?: string;
    startBuildingId: string;
    startFloorId: string;
    startSpaceId: string;
    destBuildingId: string;
    destFloorId: string;
    destSpaceId: string;
    rescuerActive: boolean;
    privacyRestricted?: boolean;
    isNavigating: boolean;
    isPaused?: boolean;
    hasPreparedRoute?: boolean;
  };
}

export interface AiCommandHost {
  getVenueSnapshot: () => AiVenueSnapshot;
  focusOverview?: () => Promise<void> | void;
  focusBuilding: (buildingId: string) => Promise<void> | void;
  focusSpace: (spaceId: string) => Promise<void> | void;
  setFloorView: (buildingId: string | undefined, floorOrAll: string) => Promise<void> | void;
  setStartLocation: (buildingId: string | undefined, floorId: string | undefined, spaceId: string) => void;
  setDestinationLocation: (buildingId: string | undefined, floorId: string | undefined, spaceId: string) => void;
  generateAndStartNavigation: (
    autoStartWalk: boolean
  ) => Promise<{ ok: boolean; summary?: string; needsStart?: boolean; error?: string }>;
  startPreparedWalk?: () => void;
  pauseNavigation: () => boolean;
  resumeNavigation: () => boolean;
  stopNavigation: () => void;
  findNearestSafeExit: (
    autoStartWalk?: boolean
  ) =>
    | Promise<{ ok: boolean; exitName?: string; distanceMeters?: number; error?: string } | void>
    | { ok: boolean; exitName?: string; distanceMeters?: number; error?: string }
    | void;
  triggerSos: (opts: {
    buildingId?: string;
    floorId?: string;
    spaceId?: string;
    notes?: string;
  }) => Promise<{
    ok: boolean;
    incidentId?: string;
    locationName: string;
    buildingName: string;
    emailStatus?: string;
  }>;
  isSystemVoiceBusy?: () => boolean;
}

type AiActionType =
  | "chat"
  | "focus_overview"
  | "focus_building"
  | "focus_space"
  | "set_floor"
  | "set_start"
  | "set_destination"
  | "navigate"
  | "find_nearest_exit"
  | "send_sos"
  | "confirm_sos"
  | "pause_navigation"
  | "resume_navigation"
  | "stop_navigation";

interface ParsedAiCommand {
  action: AiActionType;
  buildingId?: string | null;
  buildingQuery?: string | null;
  spaceId?: string | null;
  spaceQuery?: string | null;
  floorId?: string | null;
  floorChoice?: "1" | "2" | "all" | string | null;
  startBuildingId?: string | null;
  startFloorId?: string | null;
  startSpaceId?: string | null;
  startSpaceQuery?: string | null;
  destBuildingId?: string | null;
  destFloorId?: string | null;
  destSpaceId?: string | null;
  destSpaceQuery?: string | null;
  autoStartWalk?: boolean;
  askFloor?: boolean;
  sosNotes?: string | null;
  reply: string;
  _matchedLocal?: boolean;
}

const MALE_VOICE_HINT_RE =
  /\b(david|mark|guy|george|daniel|ryan|christopher|eric|roger|steffan|andrew|brian|richard|sean|ravi|prabhat|liam|connor|james|william|thomas|fred|oliver|arthur|benjamin|male|iom|iol|iog|tpe|gbd|rjs)\b|(?:^|[-_])(?:iom|iol|iog|tpe|gbd|end)(?:[-_]|$)/i;

const FEMALE_VOICE_RANK_RES: RegExp[] = [
  /\b(aria|jenny|ava|emma|michelle|ana|sonia|libby|natasha|clara|neerja|heera)\b.*\bnatural\b/i,
  /\b(zira|hazel|susan|catherine|samantha|victoria|karen|moira|veena|tessa|fiona|kate|serena|linda)\b/i,
  /\b(aria|jenny|ava|emma|michelle|ana|sonia|libby|natasha|clara|neerja|heera)\b/i,
  /(?:[-_])(?:sfg|tpf|iob|tpd|ene|enc|gbb|gbc|sfb)(?:[-_]|$)/i,
  /\bfemale\b/i,
  /\bgoogle\s+us\s+english\b/i,
  /\benglish\s+(?:united\s+states|india|united\s+kingdom)\b/i,
  /\bgoogle\b.*\bfemale\b/i,
];

let cachedFemaleVoice: SpeechSynthesisVoice | null = null;
let cachedFemaleVoiceCount = -1;
let voiceListenerBound = false;

export function pickFridayFemaleVoice(): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  if (!voiceListenerBound && typeof window.speechSynthesis.addEventListener === "function") {
    voiceListenerBound = true;
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      cachedFemaleVoice = null;
      cachedFemaleVoiceCount = -1;
    });
  }
  const voices = window.speechSynthesis.getVoices?.() || [];
  if (voices.length === 0) return null;
  if (cachedFemaleVoice && cachedFemaleVoiceCount === voices.length && voices.includes(cachedFemaleVoice)) {
    return cachedFemaleVoice;
  }

  const enVoices = voices.filter((v) => /^en\b/i.test(v.lang || ""));
  const pool = enVoices.length > 0 ? enVoices : voices;
  const voiceTag = (v: SpeechSynthesisVoice) => `${v.name || ""} ${(v as any).voiceURI || ""}`;
  const nonMalePool = pool.filter((v) => !MALE_VOICE_HINT_RE.test(voiceTag(v)));
  const baseCandidates = nonMalePool.length > 0 ? nonMalePool : pool;
  const localCandidates = baseCandidates.filter((v) => v.localService);
  // On mobile phones, cloud-only (localService=false) TTS voices frequently fail silently; strictly prefer local voices first
  const searchPools =
    isMobileVoiceDevice() && localCandidates.length > 0
      ? [localCandidates, baseCandidates]
      : [baseCandidates];

  // Prefer Microsoft Natural voices (Edge) or local offline OS female voices (never stall in Chrome/Android)
  for (const candPool of searchPools) {
    for (const re of FEMALE_VOICE_RANK_RES) {
      const localMatch = candPool.find((v) => v.localService && re.test(voiceTag(v)));
      if (localMatch) {
        cachedFemaleVoice = localMatch;
        cachedFemaleVoiceCount = voices.length;
        return localMatch;
      }
      const anyMatch = candPool.find((v) => re.test(voiceTag(v)));
      if (anyMatch) {
        cachedFemaleVoice = anyMatch;
        cachedFemaleVoiceCount = voices.length;
        return anyMatch;
      }
    }
  }

  cachedFemaleVoice = localCandidates[0] || nonMalePool[0] || null;
  cachedFemaleVoiceCount = voices.length;
  return cachedFemaleVoice;
}

type FaceMood = "idle" | "listening" | "thinking" | "speaking" | "alert";

const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  one: "1",
  first: "1",
  two: "2",
  second: "2",
  three: "3",
  third: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
};

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\bdoctor\b/g, "dr")
    .replace(/\bprofessor\b/g, "prof")
    .replace(/\bdr\./g, "dr")
    .replace(/\bprof\./g, "prof")
    .replace(/['’]/g, "")
    .replace(/[^\w\s-]/g, " ")
    .replace(/\bim(?=\s+(?:in|at|on|near|by|stuck|trapped|lost|going|trying|looking|here|there|from|outside|inside))\b/g, "i am")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeRoomPhonetics(text: string): string {
  return text
    .replace(/\b(posh|porsh|porche|porsch|portch|parch)\b/g, "porch")
    .replace(/\bcourtyard\b/g, "court yard")
    .replace(/\bbedroom\b/g, "bed room")
    .replace(/\b(?:principal|principle)s?\b/g, "principle")
    .replace(/\bwomens?\b/g, "women")
    .replace(/\blearning\s+center\b/g, "learning centre")
    .replace(/\b(?:ada\s+)?i?\s*restroom\b/g, "ada irestroomi")
    .replace(/\btoilet\b/g, "hoilet")
    .replace(/\s+/g, " ")
    .trim();
}

function stripFridayWake(text: string): string {
  return text
    .replace(/^(?:(?:okay|ok|hey|hi|hello)\s+)?friday\b[,:\s]*/i, "")
    .replace(/(?:\s+(?:in|to|for|with|please))?\s*\bfriday\b[,:\s]*$/i, "")
    .trim();
}

function normalizeSpokenNumbers(text: string): string {
  let s = normalizeText(text);
  // Convert compound spoken room numbers like "one fifty three" -> "153" or digit sequences
  s = s.replace(/\b(one|two|three|four|five|six|seven|eight|nine)\s+hundred\s+(?:and\s+)?(\d{1,2})\b/g, (_, h, r) => {
    return String(Number(NUMBER_WORDS[h]) * 100 + Number(r));
  });
  Object.entries(NUMBER_WORDS).forEach(([word, digit]) => {
    s = s.replace(new RegExp(`\\b${word}\\b`, "g"), digit);
  });
  return s;
}

function detectPreferredSpeechLang(): string {
  try {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem("crq_voice_lang") : null;
    if (saved && /^en-[A-Z]{2}$/i.test(saved)) return saved;
  } catch {}
  const browserLang = typeof navigator !== "undefined" ? navigator.language || "" : "";
  if (/^en-in$/i.test(browserLang)) return "en-IN";
  const langs = typeof navigator !== "undefined" && Array.isArray(navigator.languages) ? navigator.languages : [];
  if (langs.some((l) => /^en-in$/i.test(String(l)))) return "en-IN";
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (/^Asia\/(Kolkata|Calcutta)$/i.test(tz) && (!browserLang || /^en\b/i.test(browserLang))) {
      return "en-IN";
    }
  } catch {}
  return /^en\b/i.test(browserLang) ? browserLang : "en-US";
}

function isMobileVoiceDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
}

function pickBestSpeechAlternative(result: any, venue?: AiVenueSnapshot): { transcript: string; confidence: number } {
  const len = typeof result?.length === "number" ? result.length : 1;
  const bestTranscript = result?.[0]?.transcript?.trim() || "";
  const bestConfidence = typeof result?.[0]?.confidence === "number" ? result[0].confidence : 1;
  if (len <= 1) {
    return { transcript: bestTranscript, confidence: bestConfidence };
  }
  const hasRealVenueRoomMatch = (txt: string): boolean => {
    if (!venue) return false;
    const norm = normalizeRoomPhonetics(normalizeText(txt));
    return (
      venue.buildings.some((b) => {
        const bn = normalizeText(b.name);
        const bs = normalizeText(b.shortName);
        return (bn.length >= 4 && norm.includes(bn)) || (bs.length >= 4 && norm.includes(bs));
      }) ||
      venue.spaces.some((s) => {
        const sn = normalizeRoomPhonetics(normalizeText(s.name));
        return sn.length >= 4 && norm.includes(sn);
      })
    );
  };
  // Never overwrite what the user actually said (alt[0]) unless alt[0] has low confidence (<0.55)
  // AND fails to match any real venue place while alt[i] hits an actual building/room name cleanly.
  if (hasRealVenueRoomMatch(bestTranscript) || bestConfidence >= 0.55) {
    return { transcript: bestTranscript, confidence: bestConfidence };
  }
  for (let i = 1; i < len; i++) {
    const alt = result?.[i];
    const txt = alt?.transcript?.trim();
    if (!txt) continue;
    const altConf = typeof alt?.confidence === "number" ? alt.confidence : 0;
    if (altConf > 0 && bestConfidence > 0 && altConf < bestConfidence * 0.5) {
      continue;
    }
    if (hasRealVenueRoomMatch(txt)) {
      return {
        transcript: txt,
        confidence: altConf > 0 ? altConf : bestConfidence,
      };
    }
  }
  return { transcript: bestTranscript, confidence: bestConfidence };
}

export class CampusResQVoiceAssistant {
  private host: AiCommandHost;
  private rootEl: HTMLElement | null = null;
  private panelEl: HTMLElement | null = null;
  private toggleBtn: HTMLButtonElement | null = null;
  private micBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private logEl: HTMLElement | null = null;
  private textInput: HTMLInputElement | null = null;
  private autoListenCheckbox: HTMLInputElement | null = null;

  private recognition: any = null;
  private isListening = false;
  private intentionalMicAbort = false;
  private lastFinalResultIdx = -1;
  private wantsContinuousListen = false;
  private resumeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private isProcessingCommand = false;
  private mobileSpeechUnlocked = false;
  private consecutiveNoSpeech = 0;
  private consecutiveMicErrors = 0;
  private sleepMode = false;
  private isSpeaking = false;
  private isExpanded = false;
  private currentMood: FaceMood = "idle";
  private geminiUnavailable = false;
  private lastInterimControlAt = 0;
  private pendingPostSpeechAction: (() => void) | null = null;
  private currentSpokenText = "";
  private lastSpokenReplyAt = 0;
  private currentSpeakFinish: (() => void) | null = null;
  private bargeInAbortToken = 0;
  private autoPausedWalkForCommand = false;
  private awaitingInstructionAfterWakeWord = false;

  private pendingQuestion: "floor" | "start" | "sos_confirm" | null = null;
  private pendingBuildingId: string | null = null;
  private pendingDestSpaceId: string | null = null;
  private pendingSos: {
    buildingId?: string;
    floorId?: string;
    spaceId?: string;
    locationLabel: string;
    notes?: string;
  } | null = null;
  private history: { role: "user" | "assistant"; text: string }[] = [];

  constructor(host: AiCommandHost) {
    this.host = host;
    this.mountUI();
    this.setupSpeechRecognition();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.getVoices?.();
      window.speechSynthesis.addEventListener?.("voiceschanged", () => {
        window.speechSynthesis.getVoices?.();
      });
    }
    // Pre-warm backend API (prevents cold-start delay when Render Free service was sleeping)
    this.warmupBackend();
  }

  private warmupBackend() {
    if (typeof fetch !== "function" || typeof window === "undefined") return;
    try {
      const urls = getBackendApiCandidateUrls("/healthz");
      if (urls[0]) {
        void fetch(urls[0], { method: "GET" }).catch(() => {});
      }
    } catch {
      // Non-fatal
    }
  }

  private mountUI() {
    const existing = document.getElementById("campusresqAiRoot");
    if (existing) existing.remove();

    const styleId = "campusresq-ai-styles";
    if (!document.getElementById(styleId)) {
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent = `
        @keyframes crqAiPulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(14, 165, 233, 0.45); }
          50% { box-shadow: 0 0 0 10px rgba(14, 165, 233, 0); }
        }
        @keyframes crqAiBlink {
          0%, 92%, 100% { transform: scaleY(1); }
          96% { transform: scaleY(0.12); }
        }
        @keyframes crqAiTalk {
          0%, 100% { transform: scaleY(0.35); }
          50% { transform: scaleY(1.15); }
        }
        #campusresqAiRoot {
          position: fixed;
          bottom: 184px;
          right: 16px;
          z-index: 36;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          pointer-events: none;
          display: flex;
          flex-direction: column;
          align-items: flex-end;
        }
        #campusresqAiRoot * {
          box-sizing: border-box;
        }
        .crq-ai-pill {
          pointer-events: auto;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: rgba(15, 23, 42, 0.94);
          color: #f8fafc;
          border: 1.5px solid rgba(56, 189, 248, 0.55);
          border-radius: 999px;
          padding: 4px 8px 4px 4px;
          box-shadow: 0 6px 20px rgba(15, 23, 42, 0.35);
          backdrop-filter: blur(8px);
        }
        .crq-ai-pill.listening {
          border-color: #22c55e;
          animation: crqAiPulse 1.6s infinite;
        }
        .crq-ai-pill.speaking {
          border-color: #38bdf8;
        }
        .crq-ai-pill.alert {
          border-color: #ef4444;
        }
        .crq-face-svg .crq-eye {
          transform-box: fill-box;
          transform-origin: center;
          animation: crqAiBlink 4.2s infinite;
        }
        .crq-face-mouth-idle { display: block; }
        .crq-face-mouth-talk { display: none; transform-box: fill-box; transform-origin: center; }
        .crq-ai-speaking .crq-face-mouth-idle { display: none; }
        .crq-ai-speaking .crq-face-mouth-talk { display: block; animation: crqAiTalk 0.24s infinite ease-in-out; }
        .crq-ai-panel {
          pointer-events: auto;
          position: fixed;
          bottom: 88px;
          right: 120px;
          width: min(335px, calc(100vw - 136px));
          max-height: min(410px, calc(100vh - 160px));
          background: rgba(255, 255, 255, 0.97);
          color: #0f172a;
          border-radius: 16px;
          border: 1px solid #cbd5e1;
          box-shadow: 0 12px 34px rgba(15, 23, 42, 0.28);
          backdrop-filter: blur(10px);
          overflow: hidden;
          display: none;
          flex-direction: column;
          z-index: 10002;
        }
        .crq-ai-panel.open {
          display: flex;
        }
        body.dark-mode .crq-ai-panel {
          background: rgba(15, 23, 42, 0.97);
          color: #f8fafc;
          border-color: #334155;
        }
        body.dark-mode #crqAiInput {
          background: #0f172a;
          color: #f8fafc;
          border-color: #334155 !important;
        }
        body.dark-mode .crq-ai-chip {
          background: #1e293b !important;
          color: #e2e8f0 !important;
          border-color: #475569 !important;
        }
        @media (max-width: 899.98px) {
          #campusresqAiRoot {
            bottom: 184px;
            right: 10px;
          }
          .crq-ai-panel {
            left: 10px;
            right: 10px;
            bottom: 14px;
            width: auto;
            max-height: min(55dvh, 380px);
          }
          #crqAiInput {
            font-size: 16px !important;
          }
        }
      `;
      document.head.appendChild(style);
    }

    const root = document.createElement("div");
    root.id = "campusresqAiRoot";
    this.rootEl = root;

    root.innerHTML = `
      <div id="crqAiPill" class="crq-ai-pill">
        <button id="crqAiFaceBtn" type="button" title="Open Friday — CampusResQ Voice AI" style="display:flex; align-items:center; gap:5px; background:transparent; border:none; color:inherit; cursor:pointer; padding:0; font:inherit;">
          <span class="crq-face-wrap" style="width:34px; height:34px; border-radius:50%; background:linear-gradient(135deg,#0284c7,#2563eb); display:inline-flex; align-items:center; justify-content:center; flex-shrink:0;">
            ${this.renderFaceSvg(26)}
          </span>
          <span style="font-size:11px; font-weight:800; white-space:nowrap;">Friday</span>
        </button>
        <button id="crqAiAllowVoiceBtn" type="button" title="Allow microphone and speak commands to Friday" style="background:#0ea5e9; color:#fff; border:none; border-radius:999px; padding:5px 8px; font-size:11px; font-weight:700; cursor:pointer; white-space:nowrap;">
          🎙️
        </button>
      </div>

      <div id="crqAiPanel" class="crq-ai-panel" aria-live="polite">
        <div style="display:flex; align-items:center; justify-content:space-between; padding:10px 12px; background:linear-gradient(135deg,#0f172a,#1e3a8a); color:#fff; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div id="crqAiAvatarHero" style="width:40px; height:40px; border-radius:50%; background:linear-gradient(135deg,#38bdf8,#2563eb); display:flex; align-items:center; justify-content:center; box-shadow:0 2px 10px rgba(56,189,248,0.45);">
              ${this.renderFaceSvg(32)}
            </div>
            <div>
              <div style="font-size:13px; font-weight:800;">Friday — CampusResQ AI</div>
              <div id="crqAiStatusText" style="font-size:11px; color:#bae6fd;">Tap 🎙️ & say "Hello Friday"</div>
            </div>
          </div>
          <button id="crqAiCloseBtn" type="button" title="Minimize Friday Panel" style="background:rgba(255,255,255,0.16); color:#fff; border:none; border-radius:50%; width:28px; height:28px; cursor:pointer; font-weight:700;">−</button>
        </div>

        <div id="crqAiLog" style="flex:1; min-height:0; padding:10px 12px; max-height:220px; overflow-y:auto; display:flex; flex-direction:column; gap:8px; font-size:12px; line-height:1.4;">
          <div style="background:rgba(14,165,233,0.12); border:1px solid rgba(14,165,233,0.28); padding:8px 10px; border-radius:10px;">
            <b>Friday:</b> Map loaded! Tap <b>🎙️</b> so I can listen, or type below. Try saying: <i>"Hello Friday"</i>, <i>"Focus on Waterloo"</i>, <i>"Stop"</i> to pause walk, or <i>"Proceed"</i> to resume.
          </div>
        </div>

        <div style="padding:7px 10px; display:flex; align-items:center; gap:6px; overflow-x:auto; flex-shrink:0; border-top:1px solid rgba(148,163,184,0.2);">
          <button type="button" class="crq-ai-chip" data-cmd="Hello Friday" style="white-space:nowrap; font-size:11px; padding:5px 9px; border-radius:999px; border:1px solid #cbd5e1; background:#f8fafc; color:#0f172a; cursor:pointer; flex-shrink:0;">👋 Hello Friday</button>
          <button type="button" class="crq-ai-chip" data-cmd="Focus on Waterloo Venue" style="white-space:nowrap; font-size:11px; padding:5px 9px; border-radius:999px; border:1px solid #cbd5e1; background:#f8fafc; color:#0f172a; cursor:pointer; flex-shrink:0;">🏢 Focus Waterloo</button>
          <button type="button" class="crq-ai-chip" data-cmd="Find nearest safe exit" style="white-space:nowrap; font-size:11px; padding:5px 9px; border-radius:999px; border:1px solid #cbd5e1; background:#f8fafc; color:#0f172a; cursor:pointer; flex-shrink:0;">🏃 Nearest Exit</button>
        </div>

        <div style="padding:8px 10px; display:flex; gap:6px; align-items:center; flex-shrink:0; border-top:1px solid rgba(148,163,184,0.2);">
          <input id="crqAiInput" type="text" placeholder="Type or speak a command..." style="flex:1; min-width:0; padding:8px 10px; font-size:13px; border:1px solid #cbd5e1; border-radius:8px; outline:none;" />
          <button id="crqAiSendBtn" type="button" style="background:#2563eb; color:#fff; border:none; border-radius:8px; padding:8px 12px; font-size:12px; font-weight:700; cursor:pointer; flex-shrink:0;">Send</button>
        </div>

        <div style="padding:5px 12px 9px; display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11px; color:#64748b; flex-shrink:0;">
          <label style="display:flex; align-items:center; gap:5px; cursor:pointer;">
            <input id="crqAiAutoListen" type="checkbox" checked />
            <span>Keep listening after reply</span>
          </label>
          <span style="display:flex; align-items:center; gap:6px;">
            <button id="crqAiLangBtn" type="button" title="Switch speech recognition accent (Indian English / US English)" style="background:rgba(148,163,184,0.18); color:inherit; border:1px solid rgba(148,163,184,0.35); border-radius:999px; padding:1px 6px; font-size:10px; font-weight:700; cursor:pointer;">${detectPreferredSpeechLang() === "en-IN" ? "🇮🇳 IN" : "🇺🇸 US"}</button>
            <span id="crqAiBrainBadge">Hybrid AI (Free)</span>
          </span>
        </div>
      </div>
    `;

    document.body.appendChild(root);

    this.toggleBtn = root.querySelector("#crqAiFaceBtn");
    this.micBtn = root.querySelector("#crqAiAllowVoiceBtn");
    this.panelEl = root.querySelector("#crqAiPanel");
    this.statusEl = root.querySelector("#crqAiStatusText");
    this.logEl = root.querySelector("#crqAiLog");
    this.textInput = root.querySelector("#crqAiInput");
    this.autoListenCheckbox = root.querySelector("#crqAiAutoListen");

    this.toggleBtn?.addEventListener("click", () => {
      this.unlockMobileSpeech();
      this.warmupBackend();
      this.setExpanded(!this.isExpanded);
    });

    root.querySelector("#crqAiCloseBtn")?.addEventListener("click", () => {
      this.setExpanded(false);
    });

    this.micBtn?.addEventListener("click", () => {
      this.unlockMobileSpeech();
      this.toggleListening();
    });

    const submitInput = () => {
      this.unlockMobileSpeech();
      const val = this.textInput?.value.trim() || "";
      if (!val) return;
      if (this.textInput) this.textInput.value = "";
      this.processTextCommand(val);
    };

    root.querySelector("#crqAiSendBtn")?.addEventListener("click", submitInput);
    this.textInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitInput();
      }
    });

    root.querySelectorAll(".crq-ai-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        this.unlockMobileSpeech();
        const cmd = chip.getAttribute("data-cmd");
        if (cmd) this.processTextCommand(cmd);
      });
    });

    root.querySelector("#crqAiAvatarHero")?.addEventListener("click", () => {
      if (this.isSpeaking) {
        this.interruptSpeech();
      }
    });

    const langBtn = root.querySelector("#crqAiLangBtn") as HTMLButtonElement | null;
    langBtn?.addEventListener("click", () => {
      const next = this.recognition?.lang === "en-IN" ? "en-US" : "en-IN";
      try {
        localStorage.setItem("crq_voice_lang", next);
      } catch {}
      if (this.recognition) {
        this.recognition.lang = next;
        if (this.isListening) {
          this.intentionalMicAbort = true;
          try {
            this.recognition.abort?.() || this.recognition.stop?.();
          } catch {}
          this.isListening = false;
          this.scheduleResumeListening(80);
        }
      }
      langBtn.textContent = next === "en-IN" ? "🇮🇳 IN" : "🇺🇸 US";
      this.setMood(this.currentMood, `Accent set to ${next === "en-IN" ? "Indian English" : "US English"}`);
    });

    // Expose safe global hook for quick testing/keyboard shortcuts
    (window as any).campusResqAI = {
      processTextCommand: (text: string) => this.processTextCommand(text),
      open: () => this.setExpanded(true),
      close: () => this.setExpanded(false),
      toggleVoice: () => this.toggleListening(),
      interruptSpeech: () => this.interruptSpeech(),
    };
  }

  private renderFaceSvg(size: number): string {
    return `
      <svg class="crq-face-svg" width="${size}" height="${size}" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <circle cx="20" cy="20" r="18" fill="rgba(255,255,255,0.16)" stroke="rgba(255,255,255,0.7)" stroke-width="1.5"/>
        <ellipse class="crq-eye" cx="14" cy="16" rx="2.3" ry="2.7" fill="#ffffff"/>
        <ellipse class="crq-eye" cx="26" cy="16" rx="2.3" ry="2.7" fill="#ffffff"/>
        <path class="crq-face-mouth-idle" d="M13 24.5 Q20 29.5 27 24.5" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" fill="none"/>
        <ellipse class="crq-face-mouth-talk" cx="20" cy="25.5" rx="5.5" ry="3.6" fill="#ffffff"/>
      </svg>
    `;
  }

  public setExpanded(open: boolean) {
    this.isExpanded = open;
    if (this.panelEl) {
      this.panelEl.classList.toggle("open", open);
    }
  }

  private setMood(mood: FaceMood, statusText?: string) {
    this.currentMood = mood;
    const pill = document.getElementById("crqAiPill");
    if (pill) {
      pill.classList.remove("listening", "speaking", "alert");
      if (mood === "listening") pill.classList.add("listening");
      if (mood === "speaking") pill.classList.add("speaking");
      if (mood === "alert") pill.classList.add("alert");
    }
    this.rootEl?.classList.toggle("crq-ai-speaking", mood === "speaking");
    if (statusText && this.statusEl) {
      this.statusEl.textContent = statusText;
    }
    if (this.micBtn) {
      if (this.isListening) {
        this.micBtn.textContent = "🟢";
        this.micBtn.style.background = "#16a34a";
        this.micBtn.title = "Listening — click to pause voice";
      } else {
        this.micBtn.textContent = "🎙️";
        this.micBtn.style.background = "#0ea5e9";
        this.micBtn.title = "Allow microphone and speak commands to AI";
      }
    }
  }

  private appendMessage(sender: "You" | "AI", text: string) {
    if (!this.logEl) return;
    const div = document.createElement("div");
    if (sender === "You") {
      div.style.cssText =
        "align-self:flex-end; background:#2563eb; color:#fff; padding:7px 10px; border-radius:10px 10px 2px 10px; max-width:88%;";
      div.innerHTML = `<b>You:</b> ${this.escapeHtml(text)}`;
    } else {
      div.style.cssText =
        "align-self:flex-start; background:rgba(14,165,233,0.12); border:1px solid rgba(14,165,233,0.28); padding:7px 10px; border-radius:10px 10px 10px 2px; max-width:92%;";
      div.innerHTML = `<b>Friday:</b> ${this.escapeHtml(text)}`;
    }
    this.logEl.appendChild(div);
    while (this.logEl.children.length > 36) {
      this.logEl.firstElementChild?.remove();
    }
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  private isSpeechEcho(transcript: string, referenceText?: string): boolean {
    if (!referenceText) return false;
    const normT = normalizeText(transcript);
    if (!normT || normT.length < 5) return false;
    if (
      /\b(friday|stop|pause|wait|hold|proceed|resume|continue|cancel|remove|clear|listen|wake|sleep|sos|focus|go to|navigate|navigation|route|start|hello|hi|hey|exit|where|what|how|which|floor|level|room|office|lab|kitchen|classroom|bedroom|porch)\b/.test(
        normT
      )
    ) {
      return false;
    }
    const normRef = normalizeText(referenceText);
    if (normRef.includes(normT) || normT.includes(normRef)) return true;
    const tWords = normT.split(" ").filter((w) => w.length >= 3);
    if (tWords.length >= 3) {
      const overlap = tWords.filter((w) => normRef.includes(w)).length;
      if (overlap / tWords.length >= 0.65) return true;
    }
    return false;
  }

  private isNavSpeechEcho(transcript: string): boolean {
    if (typeof window !== "undefined") {
      const last = (window as any).__campusResqLastNavSpeech as
        | { text?: string; time?: number }
        | undefined;
      if (last?.text && last?.time && Date.now() - last.time <= 6000) {
        if (this.isSpeechEcho(transcript, last.text)) return true;
      }
    }
    if (
      this.currentSpokenText &&
      (this.isSpeaking || Date.now() - this.lastSpokenReplyAt <= 2000)
    ) {
      if (this.isSpeechEcho(transcript, this.currentSpokenText)) return true;
    }
    return false;
  }

  public interruptSpeech(): boolean {
    this.bargeInAbortToken++;
    this.pendingPostSpeechAction = null;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    const wasSpeaking = this.isSpeaking;
    this.currentSpokenText = "";
    if (this.currentSpeakFinish) {
      const fin = this.currentSpeakFinish;
      this.currentSpeakFinish = null;
      fin();
    } else {
      this.isSpeaking = false;
    }
    return wasSpeaking;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private static readonly FULL_REMOVE_NAV_RE =
    /\b(remove\s+(?:(?:the|my|this|all|whole|entire|full)\s+)*(?:navigation|route|directions)|stop\s+and\s+(?:remove|clear|delete|reset)\b.*\b(?:navigation|route|directions|everything)\b|cancel\s+(?:(?:the|my|this|all|whole|entire|full)\s+)*(?:route|navigation|directions)|clear\s+(?:(?:the|my|this|all|whole|entire|full)\s+)*(?:route|navigation|directions|everything)|stop\s+(?:(?:the|my|this|all|whole|entire|full)\s+)+(?:navigation|route|directions)|stop\s+navigation|delete\s+(?:(?:the|my|this|all|whole|entire|full)\s+)*(?:route|navigation|directions)|reset\s+(?:(?:the|my|this|all|whole|entire|full)\s+)*(?:navigation|route|directions)|exit\s+navigation|end\s+navigation)\b/;

  private static readonly SLEEP_LISTEN_RE =
    /\b(stop\s+listening|mute\s+yourself|go\s+to\s+sleep|sleep\s+mode|don\s*t\s+listen|do\s+not\s+listen|pause\s+listening)\b/;

  private static readonly WAKE_LISTEN_RE =
    /\b(start\s+listening|resume\s+listening|listen\s+to\s+me|listen\s+again|wake\s+up|turn\s+on\s+listening|friday\s+listen|listen\s+friday)\b/;

  private isNoiseOrUnaddressed(
    transcript: string,
    confidence: number,
    isBusyOrNav: boolean
  ): boolean {
    const norm = normalizeText(transcript);
    if (!norm || norm.length < 2) return true;
    if (/^(?:uh+|um+|hm+|ah+|oh+|er+|mhm+|mm+)$/.test(norm)) return true;

    const hasFriday = /\bfriday\b/.test(norm);
    const hasPendingReply =
      (this.pendingQuestion === "sos_confirm" &&
        /\b(yes|yeah|yep|yup|confirm|do it|send|ok|okay|sure|proceed|no|nope|cancel|abort)\b/.test(
          norm
        )) ||
      this.pendingQuestion === "start" ||
      this.pendingQuestion === "floor";
    const hasExplicitCmd =
      hasPendingReply ||
      CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(norm) ||
      CampusResQVoiceAssistant.SLEEP_LISTEN_RE.test(norm) ||
      CampusResQVoiceAssistant.WAKE_LISTEN_RE.test(norm) ||
      /\b(stop|pause|wait|hold on|proceed|resume|continue|remove|clear|cancel|delete|start\s+(?:the\s+)?(?:navigation|nav|route|walk)|sos|stuck|trapped|nearest|exit|focus|zoom|show|open|floor|level|building|room|whole\s+map|entire\s+map|full\s+map|overview|all\s+buildings|start from|go to|go back|navigate|navigation|route|directions|take me|change|where|what|how|which|who|when|tell me|can you|i\s+am\s+(?:in|at)|set\s+start|hello|hi|hey|lab|kitchen|office|classroom|bedroom|bed\s*room|porch|posh|washroom|canteen|lobby|meeting|stairs|lift|elevator|waterloo|school)\b/.test(
        norm
      );

    // While speaking or navigating, ignore random background chatter not addressed to Friday or a command
    const navConfidenceMin = isMobileVoiceDevice() ? 0.15 : 0.4;
    if (isBusyOrNav) {
      if (!hasFriday && !hasExplicitCmd) return true;
      if (confidence > 0 && confidence < navConfidenceMin && !hasFriday) return true;
    }

    const minConfidence = isMobileVoiceDevice() ? 0.15 : 0.35;
    if (confidence > 0 && confidence < minConfidence && !hasFriday && !hasExplicitCmd) {
      return true;
    }

    return false;
  }

  private unlockMobileSpeech() {
    if (this.mobileSpeechUnlocked) return;
    this.mobileSpeechUnlocked = true;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.getVoices?.();
      window.speechSynthesis.resume?.();
      if (!window.speechSynthesis.speaking) {
        const warm = new SpeechSynthesisUtterance("");
        warm.volume = 0;
        warm.rate = 1;
        window.speechSynthesis.speak(warm);
      }
    } catch {
      // Non-fatal
    }
  }

  private setupSpeechRecognition() {
    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) return;

    const rec = new SpeechRec();
    rec.lang = detectPreferredSpeechLang();
    rec.interimResults = true;
    // Keep desktop mic streaming continuously across commands (zero teardown gap between sentences);
    // keep mobile single-utterance mode to avoid Android Chrome duplicate transcript bugs.
    rec.continuous = !isMobileVoiceDevice();
    rec.maxAlternatives = 3;

    rec.onstart = () => {
      if (this.resumeRetryTimer !== null) {
        clearTimeout(this.resumeRetryTimer);
        this.resumeRetryTimer = null;
      }
      this.lastFinalResultIdx = -1;
      this.isListening = true;
      if (this.sleepMode) {
        this.setMood("idle", "💤 Sleeping — say 'Friday, listen' to wake");
      } else {
        this.setMood("listening", "Listening...");
      }
    };

    rec.onresult = (event: any) => {
      const resultsLen = typeof event?.results?.length === "number" ? event.results.length : 0;
      const resultIdx =
        typeof event?.resultIndex === "number" && event.resultIndex >= 0
          ? event.resultIndex
          : Math.max(0, resultsLen - 1);
      const result = event?.results?.[resultIdx] || event?.results?.[resultsLen - 1];
      const venue = this.host.getVenueSnapshot();
      const picked = pickBestSpeechAlternative(result, venue);
      const transcript = picked.transcript;
      const confidence = picked.confidence;
      if (!transcript || this.isNavSpeechEcho(transcript)) return;
      this.consecutiveMicErrors = 0;
      this.consecutiveNoSpeech = 0;

      const isBusyOrNav =
        this.isSpeaking ||
        venue.state.isNavigating ||
        Boolean(this.host.isSystemVoiceBusy?.()) ||
        Date.now() - this.lastSpokenReplyAt < 350;

      if (!result?.isFinal) {
        const hasWakeOrStop =
          /\b(friday|stop|pause|wait|quiet|hold on|proceed|resume|remove|clear|cancel|delete|start\s+(?:the\s+)?(?:navigation|nav|route|walk)|focus|go to|navigate|take me|nearest|exit|sos|hello|hi|hey|where|what|which|how|stop\s+listening)\b/i.test(
            transcript
          );

        if (!this.sleepMode && !isBusyOrNav && this.statusEl) {
          this.statusEl.textContent = `Hearing: "${transcript}"`;
        } else if (!this.sleepMode && hasWakeOrStop && this.statusEl) {
          this.statusEl.textContent = `Listening: "${transcript}"`;
        }

        // Interrupt Friday immediately when user starts speaking a wake word or instruction
        if (!this.sleepMode && hasWakeOrStop) {
          if (this.isSpeaking) {
            this.interruptSpeech();
          }
          const normInterim = normalizeText(transcript);
          if (
            venue.state.isNavigating &&
            !/\b(remove|clear|cancel|delete)\b/.test(normInterim) &&
            !CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(normInterim) &&
            !CampusResQVoiceAssistant.SLEEP_LISTEN_RE.test(normInterim)
          ) {
            this.host.pauseNavigation();
            this.autoPausedWalkForCommand = true;
          }
          // Immediate stop/pause on interim when user says "stop" / "stop it" / "pause"
          if (
            venue.state.isNavigating &&
            !/\bfriday\b/i.test(transcript) &&
            Date.now() - this.lastInterimControlAt > 1800 &&
            /^(?:stop|pause|wait|hold on|freeze)(?:\s+(?:it|this|that|now))?$/i.test(normInterim)
          ) {
            this.lastInterimControlAt = Date.now();
            this.autoPausedWalkForCommand = false;
            this.processTextCommand(transcript, { fromVoice: true, confidence });
          }
        }
        return;
      }

      if (this.lastFinalResultIdx === resultIdx && resultIdx >= 0) {
        return;
      }
      this.lastFinalResultIdx = resultIdx;

      if (
        Date.now() - this.lastInterimControlAt < 1800 &&
        /^(?:stop|pause|wait|hold on|freeze)(?:\s+(?:it|this|that|now))?$/i.test(normalizeText(transcript))
      ) {
        return;
      }

      if (this.isNoiseOrUnaddressed(transcript, confidence, isBusyOrNav)) {
        return;
      }

      this.processTextCommand(transcript, { fromVoice: true, confidence });
    };

    rec.onerror = (event: any) => {
      this.isListening = false;
      const err = event?.error;
      const abortedByApp = this.intentionalMicAbort;
      this.intentionalMicAbort = false;

      if (err === "not-allowed" || err === "service-not-allowed") {
        this.wantsContinuousListen = false;
        this.setMood("alert", "Microphone blocked. Allow mic or type below.");
        this.appendMessage(
          "AI",
          "Microphone permission was denied. Please allow microphone access in your browser address bar, or type your command below."
        );
      } else if (err === "aborted") {
        // Expected on mobile when speakReply aborts capture before TTS; never treat as fatal error
        if (this.wantsContinuousListen && !abortedByApp && !this.isSpeaking) {
          this.scheduleResumeListening(80);
        }
      } else if (err === "no-speech" && this.wantsContinuousListen) {
        this.consecutiveNoSpeech++;
        const vState = this.host.getVenueSnapshot?.().state;
        const navActiveOrPaused = Boolean(vState?.isNavigating || vState?.isPaused);
        // Only auto-sleep after prolonged idle silence (~35s), and never during active/paused navigation
        if (isMobileVoiceDevice() && !navActiveOrPaused && this.consecutiveNoSpeech >= 12) {
          this.wantsContinuousListen = false;
          this.setMood("idle", "Tap 🎙️ to speak");
          return;
        }
        this.scheduleResumeListening(isMobileVoiceDevice() ? 70 : 60);
      } else if (this.wantsContinuousListen) {
        this.consecutiveMicErrors++;
        if (this.consecutiveMicErrors >= 5) {
          this.wantsContinuousListen = false;
          const hint =
            err === "network"
              ? "Browser speech service unreachable (check Chrome/network or Brave Shields). You can still type commands below."
              : err === "audio-capture"
              ? "Microphone unavailable or busy in another tab/app. Close other mic tabs or select your mic in browser settings."
              : `Voice recognition stopped (${err || "unknown error"}). Type below or click 🎙️ to retry.`;
          this.setMood("alert", `Mic error (${err || "error"}) — check mic or type below`);
          this.appendMessage("AI", hint);
        } else {
          this.scheduleResumeListening(250);
        }
      } else {
        this.setMood(
          "idle",
          this.sleepMode ? "💤 Sleeping — say 'Friday, listen' to wake" : "Ready. Click 🎙️ to speak."
        );
      }
    };

    rec.onend = () => {
      this.isListening = false;
      const abortedByApp = this.intentionalMicAbort;
      this.intentionalMicAbort = false;
      if (this.wantsContinuousListen) {
        if (!abortedByApp && !this.isSpeaking) {
          this.scheduleResumeListening(60);
        }
      } else if (!this.isSpeaking && !this.isProcessingCommand) {
        this.setMood(
          "idle",
          this.sleepMode ? "💤 Sleeping — say 'Friday, listen' to wake" : "Voice standby"
        );
      }
    };

    this.recognition = rec;
  }

  public toggleListening() {
    this.setExpanded(true);
    this.unlockMobileSpeech();

    if (!this.recognition) {
      this.setMood("alert", "Speech recognition unavailable in this browser.");
      this.appendMessage(
        "AI",
        "Voice recognition is supported in Chrome, Edge, and Android Chrome. You can still type any command in the box below!"
      );
      return;
    }

    if (this.isListening || this.wantsContinuousListen) {
      this.wantsContinuousListen = false;
      this.sleepMode = false;
      if (this.resumeRetryTimer !== null) {
        clearTimeout(this.resumeRetryTimer);
        this.resumeRetryTimer = null;
      }
      try {
        this.recognition.stop();
      } catch {}
      this.isListening = false;
      this.setMood("idle", "Voice paused");
      return;
    }

    // Trigger SpeechRecognition.start() synchronously inside user gesture (required by mobile Safari/Chrome)
    this.consecutiveMicErrors = 0;
    this.consecutiveNoSpeech = 0;
    this.sleepMode = false;
    this.wantsContinuousListen = true;
    this.setMood("listening", "Starting mic...");
    this.tryResumeListening();
  }

  private scheduleResumeListening(delayMs = 150) {
    if (!this.recognition || !this.wantsContinuousListen || this.isListening) {
      return;
    }
    if (this.resumeRetryTimer !== null) {
      clearTimeout(this.resumeRetryTimer);
    }
    this.resumeRetryTimer = setTimeout(() => {
      this.resumeRetryTimer = null;
      this.tryResumeListening();
    }, delayMs);
  }

  private tryResumeListening() {
    if (!this.recognition || !this.wantsContinuousListen || this.isListening) {
      return;
    }
    if (this.resumeRetryTimer !== null) {
      clearTimeout(this.resumeRetryTimer);
      this.resumeRetryTimer = null;
    }
    // On mobile phones, SpeechRecognition & SpeechSynthesis share hardware audio; only pause capture while Friday is speaking.
    // On desktop, keep recognition active permanently so follow-up commands and barge-in never miss a word.
    const blockForSpeaking = isMobileVoiceDevice() ? this.isSpeaking : false;

    // Keep mic alive while Gemini is thinking so follow-up commands aren't dropped; only wait for mobile TTS output
    if (blockForSpeaking) {
      this.scheduleResumeListening(80);
      return;
    }
    this.intentionalMicAbort = false;
    try {
      this.recognition.start();
    } catch {
      // Browser may still be tearing down previous recognition session; retry cleanly
      if (this.wantsContinuousListen && !this.isListening) {
        this.scheduleResumeListening(140);
      }
    }
  }

  private speakReply(text: string): Promise<void> {
    return new Promise((resolve) => {
      if (!("speechSynthesis" in window) || !text) {
        resolve();
        return;
      }

      this.isSpeaking = true;
      this.currentSpokenText = text;
      this.setMood(
        "speaking",
        isMobileVoiceDevice() ? "Speaking..." : "Speaking... (interrupt anytime)"
      );

      // Mobile shared audio hardware: stop recognition cleanly during TTS to avoid speaker echo & audio clipping.
      // Desktop: keep SpeechRecognition active during Friday's speech for hands-free barge-in.
      const isMobile = isMobileVoiceDevice();
      let stoppedMobileMic = false;
      if (isMobile) {
        if (this.isListening && this.recognition) {
          this.intentionalMicAbort = true;
          try {
            this.recognition.abort?.() || this.recognition.stop?.();
            stoppedMobileMic = true;
          } catch {}
          this.isListening = false;
        }
      } else if (this.wantsContinuousListen && !this.isListening) {
        setTimeout(() => this.tryResumeListening(), 60);
      }

      try {
        const hadActiveSpeech = Boolean(
          window.speechSynthesis.speaking || window.speechSynthesis.pending
        );
        if (hadActiveSpeech) {
          window.speechSynthesis.cancel();
        }
        if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume?.();
        }

        const startSpeak = (allowCustomVoice = true) => {
          try {
            const utterance = new SpeechSynthesisUtterance(text);
            const femaleVoice = allowCustomVoice ? pickFridayFemaleVoice() : null;
            if (femaleVoice) {
              utterance.voice = femaleVoice;
              utterance.lang = femaleVoice.lang || "en-US";
            } else {
              utterance.lang = "en-US";
            }
            utterance.volume = 1;
            utterance.rate = isMobile ? 1.08 : 1.14;
            utterance.pitch = femaleVoice ? 1.08 : 1.18;

            // Keep strong reference on window to avoid Chrome SpeechSynthesisUtterance GC bug
            const bag: any[] = ((window as any).__campusResqUtterances =
              (window as any).__campusResqUtterances || []);
            bag.push(utterance);

            const speakStartedAt = Date.now();
            let settled = false;
            let watchdog: any = null;
            const finish = (ev?: any) => {
              if (settled) return;
              settled = true;
              if (watchdog) clearTimeout(watchdog);
              const idx = bag.indexOf(utterance);
              if (idx >= 0) bag.splice(idx, 1);

              // On mobile Chrome/Android, if a selected voice pack fails silently (<120ms for >12 chars),
              // immediately retry once using default system TTS with warm female pitch.
              const failedTooFast =
                isMobile &&
                allowCustomVoice &&
                femaleVoice &&
                text.length > 12 &&
                (ev?.type === "error" || Date.now() - speakStartedAt < 120);
              if (failedTooFast) {
                startSpeak(false);
                return;
              }

              if (this.currentSpeakFinish === finish) {
                this.currentSpeakFinish = null;
              }
              this.lastSpokenReplyAt = Date.now();
              this.currentSpokenText = "";
              this.isSpeaking = false;
              const autoContinue = this.autoListenCheckbox ? this.autoListenCheckbox.checked : true;
              if (this.sleepMode) {
                this.setMood("idle", "💤 Sleeping — say 'Friday, listen' to wake");
              } else if (this.wantsContinuousListen && autoContinue) {
                if (this.isListening) {
                  this.setMood("listening", "Listening...");
                } else {
                  this.setMood("idle", "Starting mic...");
                  this.scheduleResumeListening(isMobile ? 100 : 60);
                }
              } else {
                this.setMood("idle", "Ready for next command");
              }
              resolve();
            };

            this.currentSpeakFinish = finish;
            watchdog = setTimeout(() => finish(), Math.min(11000, Math.max(2500, text.length * 85)));
            utterance.onend = () => finish({ type: "end" });
            utterance.onerror = () => finish({ type: "error" });
            if (window.speechSynthesis.paused) {
              window.speechSynthesis.resume?.();
            }
            window.speechSynthesis.speak(utterance);
          } catch {
            this.currentSpeakFinish = null;
            this.currentSpokenText = "";
            this.isSpeaking = false;
            this.setMood("idle", "Ready");
            resolve();
          }
        };

        // On mobile, allow Android/iOS AudioManager brief handoff from mic capture before starting TTS playback
        const startDelayMs = isMobile
          ? Math.max(stoppedMobileMic ? 110 : 40, hadActiveSpeech ? 90 : 0)
          : hadActiveSpeech
          ? 50
          : 0;
        if (startDelayMs > 0) {
          setTimeout(() => startSpeak(true), startDelayMs);
        } else {
          startSpeak(true);
        }
      } catch {
        this.currentSpeakFinish = null;
        this.currentSpokenText = "";
        this.isSpeaking = false;
        this.setMood("idle", "Ready");
        resolve();
      }
    });
  }

  private tryInstantNavControl(
    transcript: string,
    venue: AiVenueSnapshot
  ): ParsedAiCommand | null {
    const normFull = normalizeText(transcript);
    const stripped = stripFridayWake(normFull);
    if (!stripped) return null;

    const hasNavOrRoute = Boolean(
      venue.state.isNavigating || venue.state.isPaused || venue.state.hasPreparedRoute
    );
    const isShortRemove =
      hasNavOrRoute &&
      /^(?:please\s+)?(?:remove|clear|cancel|delete|reset)(?:\s+(?:it|this|that|nav|navigation|route))?(?:\s+please)?$/.test(
        stripped
      );

    if (
      isShortRemove ||
      CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(normFull) ||
      CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(stripped)
    ) {
      return {
        action: "stop_navigation",
        reply: "Navigation removed.",
        _matchedLocal: true,
      };
    }

    if (
      (venue.state.isPaused || venue.state.hasPreparedRoute) &&
      !/\b(?:from|to|nearest|exit|focus|sos)\b/.test(stripped) &&
      (/\b(proceed|resume|continue|go again|keep going|restart|go ahead|start walk|begin walk)\b/.test(
        stripped
      ) ||
        /\b(?:start|resume|continue|begin)\s+(?:the\s+|my\s+)?(?:navigation|nav|route|walk)\b/.test(
          stripped
        ))
    ) {
      return {
        action: "resume_navigation",
        reply: venue.state.isPaused ? "Resuming navigation." : "Starting walk now.",
        _matchedLocal: true,
      };
    }

    if (
      venue.state.isNavigating &&
      (/\b(stop|pause|hold on|hold|wait|freeze)\b/.test(stripped) ||
        /^quiet$/.test(stripped))
    ) {
      return {
        action: "pause_navigation",
        reply: "Paused. Say proceed.",
        _matchedLocal: true,
      };
    }

    return null;
  }

  public async processTextCommand(
    transcript: string,
    options?: { fromVoice?: boolean; confidence?: number }
  ): Promise<string> {
    const clean = transcript.trim();
    if (!clean) return "";

    const norm = normalizeText(clean);
    const strippedWake = stripFridayWake(norm);

    const isWakeCommand =
      CampusResQVoiceAssistant.WAKE_LISTEN_RE.test(norm) ||
      /^listen(?:\s+please|\s+now)?$/.test(strippedWake);
    const isSleepCommand = CampusResQVoiceAssistant.SLEEP_LISTEN_RE.test(norm);

    // When sleeping, ignore all spoken background talk/questions unless explicitly woken
    if (this.sleepMode) {
      if (!isWakeCommand && options?.fromVoice) {
        return "";
      }
      if (isSleepCommand) {
        return "";
      }
    }

    // Barge-in: interrupt any in-flight Friday speech immediately when user speaks/sends a new command
    const wasSpeakingBefore = this.isSpeaking;
    if (wasSpeakingBefore) {
      this.interruptSpeech();
    }

    // Handle "stop listening" command -> enter silent standby until "start listening"
    if (isSleepCommand) {
      this.sleepMode = true;
      this.autoPausedWalkForCommand = false;
      this.awaitingInstructionAfterWakeWord = false;
      this.setExpanded(true);
      this.appendMessage("You", clean);
      this.history.push({ role: "user", text: clean });
      const sleepReply = "Stopped listening. Say Friday listen to wake.";
      this.appendMessage("AI", sleepReply);
      this.history.push({ role: "assistant", text: sleepReply });
      await this.speakReply(sleepReply);
      this.setMood("idle", "💤 Sleeping — say 'Friday, listen' to wake");
      return sleepReply;
    }

    // Handle wake command ("start listening", "Friday, listen", optionally followed by a question)
    let effectiveInput = clean;
    if (isWakeCommand) {
      this.sleepMode = false;
      const trailing = clean
        .replace(
          /^(?:(?:okay|ok|hey|hi)\s+)?(?:friday\s+)?(?:start\s+listening|resume\s+listening|wake\s+up|turn\s+on\s+listening|listen(?:\s+to\s+me|\s+again|\s+now|\s+friday)?)\b(?:\s+and\s+|\s*[,:\-]\s*|\s+)?/i,
          ""
        )
        .trim();
      if (!trailing || trailing.length < 3) {
        this.setExpanded(true);
        this.appendMessage("You", clean);
        this.history.push({ role: "user", text: clean });
        const wakeReply = "I'm listening.";
        this.appendMessage("AI", wakeReply);
        this.history.push({ role: "assistant", text: wakeReply });
        await this.speakReply(wakeReply);
        return wakeReply;
      }
      effectiveInput = trailing;
    }

    // If user said ONLY "Friday" / "Hey Friday" / "Okay Friday" while Friday was talking or navigating,
    // stop talking and wait silently for their actual instruction first!
    const isWakeWordOnly = /^(?:(?:hey|okay|ok)\s+)?friday$/.test(norm);
    if (
      isWakeWordOnly &&
      (wasSpeakingBefore || this.autoPausedWalkForCommand || this.host.getVenueSnapshot().state.isNavigating)
    ) {
      if (this.host.getVenueSnapshot().state.isNavigating) {
        this.host.pauseNavigation();
        this.autoPausedWalkForCommand = true;
      }
      this.awaitingInstructionAfterWakeWord = true;
      this.setExpanded(true);
      this.appendMessage("You", clean);
      const ack = "Yes?";
      this.appendMessage("AI", ack);
      await this.speakReply(ack);
      return ack;
    }

    this.setMood("thinking", "Responding...");
    this.isProcessingCommand = true;

    const speechToken = this.bargeInAbortToken;
    const venue = this.host.getVenueSnapshot();
    let parsed: ParsedAiCommand | null = null;
    try {
      parsed = this.tryInstantNavControl(effectiveInput, venue);

      // Local-first 0ms resolution for explicit map/nav/SOS commands; general questions go to Gemini
      if (!parsed) {
        const localCmd = this.parseCommandLocally(effectiveInput, venue);
        if (localCmd._matchedLocal !== false) {
          parsed = localCmd;
        } else if (!this.geminiUnavailable) {
          parsed = await this.tryGeminiBackend(effectiveInput, venue);
        }
        const isNonAnswerVoiceNoise =
          options?.fromVoice &&
          !isWakeCommand &&
          !/\bfriday\b/i.test(clean) &&
          (!parsed ||
            (parsed.action === "chat" &&
              /\b(didn'?t\s+(?:quite\s+)?(?:catch|understand)|could\s+not\s+(?:quite\s+)?understand|can'?t\s+(?:quite\s+)?understand|not\s+(?:quite\s+)?understand|could you\s+(?:please\s+)?repeat|say that again|not\s+sure\s+what\s+you)\b/i.test(
                parsed.reply || ""
              )));
        if (isNonAnswerVoiceNoise) {
          return "";
        }
        if (!parsed) {
          parsed = localCmd;
        }
      }
    } finally {
      this.isProcessingCommand = false;
      if (this.wantsContinuousListen && !this.isListening && !this.isSpeaking) {
        this.scheduleResumeListening(120);
      }
    }

    if (speechToken !== this.bargeInAbortToken) {
      return "";
    }

    this.setExpanded(true);
    this.appendMessage("You", clean);
    this.history.push({ role: "user", text: clean });

    this.pendingPostSpeechAction = null;
    const finalReply = await this.executeParsedCommand(parsed, venue);
    const postAction = this.pendingPostSpeechAction;
    this.pendingPostSpeechAction = null;

    this.appendMessage("AI", finalReply);
    this.history.push({ role: "assistant", text: finalReply });
    if (this.history.length > 12) {
      this.history = this.history.slice(-12);
    }
    await this.speakReply(finalReply);
    if (postAction && speechToken === this.bargeInAbortToken && !this.sleepMode) {
      postAction();
    } else if (
      this.autoPausedWalkForCommand &&
      speechToken === this.bargeInAbortToken &&
      !this.sleepMode &&
      parsed.action !== "stop_navigation" &&
      parsed.action !== "pause_navigation" &&
      parsed.action !== "navigate"
    ) {
      this.autoPausedWalkForCommand = false;
      this.awaitingInstructionAfterWakeWord = false;
      this.host.resumeNavigation();
    } else if (
      parsed.action === "stop_navigation" ||
      parsed.action === "pause_navigation" ||
      parsed.action === "navigate"
    ) {
      this.autoPausedWalkForCommand = false;
      this.awaitingInstructionAfterWakeWord = false;
    }
    return finalReply;
  }

  private async tryGeminiBackend(
    transcript: string,
    venue: AiVenueSnapshot
  ): Promise<ParsedAiCommand | null> {
    const urls = getBackendApiCandidateUrls("/api/ai/command");
    const looksLikeCampusQuery =
      /\b(building|floor|level|room|classroom|office|porch|posh|waterloo|school|dr|prof|washroom|kitchen|bed\s*room|bedroom|cafeteria|library|courtyard|exit|sos|stuck|route|navigate|navigation|focus|zoom|start|destination|fill|set|select)\b/i.test(
        transcript
      );
    const compactVenue = looksLikeCampusQuery
      ? {
          buildings: venue.buildings.map((b) => {
            const uniqNames: string[] = [];
            const seen = new Set<string>();
            for (const sp of venue.spaces) {
              if (sp.buildingId !== b.id) continue;
              const n = sp.name.trim();
              const key = n.toLowerCase();
              if (n.length < 2 || seen.has(key)) continue;
              seen.add(key);
              uniqNames.push(n);
              if (uniqNames.length >= 45) break;
            }
            return {
              id: b.id,
              name: b.name,
              shortName: b.shortName,
              floors: b.floors,
              sampleSpaces: uniqNames,
            };
          }),
          professors: venue.professors,
          note: "Put spoken room/location names into startSpaceQuery / destSpaceQuery / spaceQuery so the app fuzzy-matches exact room IDs locally.",
        }
      : undefined;

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(14000)
            : undefined,
          body: JSON.stringify(
            looksLikeCampusQuery
              ? {
                  transcript,
                  venue: compactVenue,
                  state: {
                    ...venue.state,
                    pendingQuestion: this.pendingQuestion,
                    pendingBuildingId: this.pendingBuildingId,
                  },
                  clientDateTime: {
                    iso: new Date().toISOString(),
                    local: new Date().toString(),
                    dayOfWeek: new Date().toLocaleDateString("en-US", { weekday: "long" }),
                    date: new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }),
                    time: new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
                    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                  },
                  history: this.history.slice(-2),
                }
              : {
                  transcript,
                  simpleChat: true,
                  clientDateTime: {
                    dayOfWeek: new Date().toLocaleDateString("en-US", { weekday: "long" }),
                    date: new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }),
                    time: new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
                  },
                }
          ),
        });
        const ct = res.headers.get("content-type") || "";
        if (!res.ok || !ct.includes("application/json")) continue;

        const data = await res.json();
        if (data?.ok && data?.command) {
          const badge = document.getElementById("crqAiBrainBadge");
          if (badge) badge.textContent = "Gemini AI + Local";
          return { ...(data.command as ParsedAiCommand), _fromGemini: true } as any;
        }
        if (data?.reason === "not_configured") {
          this.geminiUnavailable = true;
          const badge = document.getElementById("crqAiBrainBadge");
          if (badge) badge.textContent = "Local Voice AI (Free)";
          return null;
        }
        return null;
      } catch {
        // try next URL
      }
    }
    return null;
  }

  private resolveBuilding(
    venue: AiVenueSnapshot,
    id?: string | null,
    query?: string | null
  ): AiBuildingInfo | undefined {
    if (id) {
      const byId = venue.buildings.find((b) => b.id === id);
      if (byId) return byId;
    }
    if (!query) return undefined;
    const q = normalizeSpokenNumbers(query);

    // Check explicit building names first (avoid matching room names like "Office 1" as "Office Building 1")
    const specificMatches: { keys: string[]; match: (b: AiBuildingInfo) => boolean }[] = [
      {
        keys: ["office building 1", "office building"],
        match: (b) => b.name.toLowerCase().includes("office building"),
      },
      {
        keys: ["main building", "school"],
        match: (b) => b.name.toLowerCase().includes("school") || b.name.toLowerCase().includes("main building"),
      },
      {
        keys: ["waterloo", "water loo"],
        match: (b) => b.name.toLowerCase().includes("waterloo"),
      },
    ];
    for (const item of specificMatches) {
      if (item.keys.some((k) => q.includes(k))) {
        const found = venue.buildings.find(item.match);
        if (found) return found;
      }
    }

    // Direct name match
    for (const b of venue.buildings) {
      const bName = normalizeText(b.name);
      const bShort = normalizeText(b.shortName);
      if (q.includes(bName) || (bShort && q.includes(bShort))) {
        return b;
      }
    }

    // Generic numbered building cues ("building 1", "building 2", "building 3", "building x", "building y")
    if (/\bbuilding\s*1\b/.test(q) || /\b1\s*building\b/.test(q)) return venue.buildings[0];
    if (/\bbuilding\s*2\b/.test(q) || /\b2\s*building\b/.test(q)) return venue.buildings[1];
    if (/\bbuilding\s*3\b/.test(q) || /\b3\s*building\b/.test(q)) return venue.buildings[2];
    if (/\bbuilding\s*x\b/.test(q)) return venue.buildings[0];
    if (/\bbuilding\s*y\b/.test(q)) return venue.buildings[2] || venue.buildings[1];

    return undefined;
  }

  private resolveFloorChoice(
    building: AiBuildingInfo,
    floorId?: string | null,
    floorChoice?: string | null,
    textQuery?: string | null
  ): { id: string; label: string; note?: string } | undefined {
    if (floorId === "all" || floorChoice === "all") {
      return { id: "all", label: "all floors (whole building)" };
    }
    if (floorId && building.floors.some((f) => f.id === floorId)) {
      const fObj = building.floors.find((f) => f.id === floorId)!;
      return { id: fObj.id, label: fObj.name };
    }

    const q = normalizeSpokenNumbers(textQuery || "");
    if (
      q.includes("whole building") ||
      q.includes("all floor") ||
      q.includes("full building") ||
      q.includes("entire building") ||
      q.includes("overview")
    ) {
      return { id: "all", label: "all floors (whole building)" };
    }

    if (
      floorChoice === "2" ||
      /\b(floor\s*2|2\s*floor|level\s*2|level\s*21|2nd\s*floor|second\s*floor|upper\s*floor|upstairs?)\b/.test(q)
    ) {
      if (building.floors.length >= 2) {
        return { id: building.floors[1].id, label: building.floors[1].name };
      }
      return {
        id: building.floors[0].id,
        label: building.floors[0].name,
        note: `${building.name} only has ${building.floors[0].name}, so I opened ${building.floors[0].name}.`,
      };
    }

    if (
      floorChoice === "1" ||
      /\b(floor\s*1|1\s*floor|level\s*1|1st\s*floor|first\s*floor|ground\s*floor|downstairs?)\b/.test(q)
    ) {
      return { id: building.floors[0].id, label: building.floors[0].name };
    }

    return undefined;
  }

  private resolveBuildingAndFloorContext(
    venue: AiVenueSnapshot,
    explicitBuildingId?: string | null,
    query?: string | null,
    fallbackBuildingId?: string | null
  ): {
    building?: AiBuildingInfo;
    floor?: { id: string; label: string; note?: string };
  } {
    let building = this.resolveBuilding(venue, explicitBuildingId, query);
    const q = normalizeSpokenNumbers(query || "");
    const asksUpperFloor =
      /\b(floor\s*2|2\s*floor|level\s*2|level\s*21|2nd\s*floor|second\s*floor|upper\s*floor|upstairs?)\b/.test(q);
    const asksAnyFloor =
      asksUpperFloor ||
      /\b(floor\s*1|1\s*floor|level\s*1|1st\s*floor|first\s*floor|ground\s*floor|downstairs?)\b/.test(q);

    if (!building && asksUpperFloor) {
      building = venue.buildings.find((b) => (b.floors?.length || 0) >= 2);
    }
    if (!building && asksAnyFloor && fallbackBuildingId) {
      building = venue.buildings.find((b) => b.id === fallbackBuildingId);
    }
    if (!building && asksAnyFloor) {
      building =
        venue.buildings.find((b) => (b.floors?.length || 0) >= 2) ||
        venue.buildings[0];
    }

    const floor = building
      ? this.resolveFloorChoice(building, null, null, query)
      : undefined;
    return { building, floor };
  }

  private resolveSpace(
    venue: AiVenueSnapshot,
    spaceId?: string | null,
    query?: string | null,
    buildingId?: string,
    floorId?: string,
    options?: { strictRoomCue?: boolean }
  ): AiSpaceInfo | undefined {
    if (spaceId) {
      const exact = venue.spaces.find((s) => s.id === spaceId);
      if (exact) return exact;
    }
    if (!query) return undefined;

    let q = normalizeRoomPhonetics(normalizeSpokenNumbers(query));

    // Check professor directory alias first (e.g. "Dr. Smith" -> "Office 101")
    for (const [profName, officeName] of Object.entries(venue.professors)) {
      const normProf = normalizeText(profName);
      const lastName = normProf.split(" ").pop() || normProf;
      if (q.includes(normProf) || (lastName.length >= 3 && q.includes(lastName))) {
        const profSpace = venue.spaces.find(
          (s) => s.name.toLowerCase() === officeName.toLowerCase()
        );
        if (profSpace) return profSpace;
      }
    }

    let pool = venue.spaces;
    if (buildingId) {
      const bPool = pool.filter((s) => s.buildingId === buildingId);
      if (bPool.length > 0) pool = bPool;
    }
    if (floorId && floorId !== "all") {
      const fPool = pool.filter((s) => s.floorId === floorId);
      if (fPool.length > 0) pool = fPool;
    }

    // Clean filler and building/floor phrases BEFORE digit extraction so "level 2" never matches "Office 2"
    const cleanQ = stripFridayWake(q)
      .replace(/\b(main building|office building 1|office building|waterloo venue|waterloo|school)\b/g, " ")
      .replace(/\b(?:of|on|at|in|to|from)?\s*\b(?:level|floor|fl)\s*(?:number|no)?\s*\d+\b/g, " ")
      .replace(/\b(?:1st|first|2nd|second|3rd|third|ground|upper|upstairs|upstair|downstairs|downstair)\s*(?:floor|level)?\b/g, " ")
      .replace(/\broom\s*(?:number|no)?(?=\s*\d)\b/g, " ")
      .replace(/\b(did you know that|tell me|i am|im|i m|stuck|currently|in|at|from|to|of|on|go|navigate|navigation|start|destiny|number|the|building|floor|level|send|sos|please|help|me|focus|zoom|show|find|locate|want|you)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!cleanQ) return undefined;

    const qTokens = cleanQ.split(" ").filter((t) => t.length > 0);
    const qDigits = cleanQ.match(/\d+/g) || [];

    // When checking whether a "focus ..." command refers to a room vs a building,
    // allow explicit room keywords, >=2 digit room numbers, OR any known real space word (e.g. "porch", "kitchen", "courtyard").
    if (options?.strictRoomCue) {
      const hasRoomCue =
        /\b(room|classroom|office|lab|washroom|canteen|bedroom|bed room|staff|meeting|storage|dr|prof|hall|lobby|library|porch|court yard|courtyard|kitchen|cafeteria|reception|copier|locker|music|maintenance|drawing|bath|hoilet|toilet|door|entrance|exit|restroom)\b/.test(q) ||
        /\b\d{2,}\b/.test(q) ||
        pool.some((s) => {
          const sTokens = normalizeText(s.name).split(" ").filter((w) => w.length >= 3);
          return sTokens.some((sw) => qTokens.includes(sw));
        });
      if (!hasRoomCue) return undefined;
    }

    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const firstFloorByBuilding = new Map<string, string>();
    for (const b of venue.buildings) {
      if (b.floors?.[0]?.id) firstFloorByBuilding.set(b.id, b.floors[0].id);
    }

    // Score each candidate space
    let best: AiSpaceInfo | undefined;
    let bestScore = 0;

    for (const s of pool) {
      const sNorm = normalizeRoomPhonetics(normalizeText(s.name));
      const sTokens = sNorm.split(" ").filter((w) => w.length > 0);
      let score = 0;

      if (sNorm === cleanQ) {
        score += 100;
      } else if (sNorm.length <= 2) {
        // Guard single-letter / single-digit spaces like "H" or "4" against hijacking substrings ("posh", "144")
        if (qTokens.includes(sNorm)) score += 70;
      } else {
        if (cleanQ.length >= 2 && new RegExp(`\\b${esc(cleanQ)}\\b`).test(sNorm)) score += 70;
        else if (new RegExp(`\\b${esc(sNorm)}\\b`).test(cleanQ)) score += 65;
        else if (cleanQ.length >= 3 && sNorm.includes(cleanQ)) score += 45;
        else if (cleanQ.length >= 3 && cleanQ.includes(sNorm)) score += 40;
      }

      const sDigits = sNorm.match(/\d+/g) || [];
      let digitMatched = false;
      for (const d of qDigits) {
        if (sDigits.includes(d)) {
          score += 45;
          digitMatched = true;
        }
      }
      // If user explicitly gave a multi-digit room number and this room has different digits, penalize
      if (qDigits.length > 0 && !digitMatched && sDigits.length > 0) {
        score -= 25;
      }

      for (const tok of qTokens) {
        if (tok === "room" && sNorm !== "room") continue;
        if (tok.length >= 2) {
          if (sTokens.includes(tok)) score += 26;
          else if (tok.length >= 4 && sNorm.includes(tok)) score += 14;
        }
      }

      // Tie-breaker for duplicate names across floors (e.g. "Porch" on Level 1 vs Level 2):
      // prefer currently focused floor if inside this building, otherwise ground floor (Level 1)
      if (score >= 24) {
        if (s.floorId && s.floorId === venue.state.focusedFloorId) score += 5;
        else if (s.floorId && s.floorId === firstFloorByBuilding.get(s.buildingId)) score += 3;
      }

      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }

    // Require digit match if user explicitly asked for a multi-digit room number (avoid guessing wrong room)
    if (qDigits.some((d) => d.length >= 2) && best) {
      const bestDigits = normalizeText(best.name).match(/\d+/g) || [];
      const hasDigitMatch = qDigits.some((d) => bestDigits.includes(d));
      if (!hasDigitMatch) return undefined;
    }

    return bestScore >= 24 ? best : undefined;
  }

  private suggestRoomsInBuilding(
    venue: AiVenueSnapshot,
    buildingId?: string | null,
    query?: string | null
  ): string[] {
    let pool = buildingId
      ? venue.spaces.filter((s) => s.buildingId === buildingId)
      : venue.spaces;
    const q = normalizeRoomPhonetics(normalizeText(query || ""));
    if (q.includes("classroom")) {
      const cls = pool.filter((s) => s.name.toLowerCase().includes("classroom"));
      if (cls.length > 0) pool = cls;
    } else if (q.includes("office")) {
      const off = pool.filter((s) => s.name.toLowerCase().includes("office"));
      if (off.length > 0) pool = off;
    }
    const qDigits = q.match(/\d+/g) || [];
    const seen = new Set<string>();
    const deduped = pool.filter((s) => {
      const k = s.name.toLowerCase();
      if (s.name.trim().length < 2 || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (qDigits.length > 0) {
      const target = qDigits[0];
      deduped.sort((a, b) => {
        const aDig = (a.name.match(/\d+/) || [""])[0];
        const bDig = (b.name.match(/\d+/) || [""])[0];
        const aPref = aDig && target.startsWith(aDig.slice(0, 2)) ? 1 : 0;
        const bPref = bDig && target.startsWith(bDig.slice(0, 2)) ? 1 : 0;
        if (bPref !== aPref) return bPref - aPref;
        return Math.abs(Number(aDig || 0) - Number(target)) - Math.abs(Number(bDig || 0) - Number(target));
      });
    }
    return deduped.slice(0, 3).map((s) => s.name);
  }

  private parseCommandLocally(transcript: string, venue: AiVenueSnapshot): ParsedAiCommand {
    const rawNorm = normalizeSpokenNumbers(transcript);
    const norm = stripFridayWake(rawNorm) || rawNorm;

    // -1. Pending SOS confirmation gate (must confirm before dispatching SOS)
    if (this.pendingQuestion === "sos_confirm" && this.pendingSos) {
      if (/\b(no|nope|cancel|don t|do not|stop|never mind|abort|false)\b/.test(norm)) {
        this.pendingQuestion = null;
        this.pendingSos = null;
        return {
          action: "chat",
          reply: "SOS cancelled.",
        };
      }
      if (/\b(yes|yeah|yep|yup|confirm|do it|send|send it|ok|okay|sure|proceed)\b/.test(norm)) {
        return {
          action: "confirm_sos",
          reply: "Sending SOS.",
        };
      }
      // Unrelated command clears pending SOS prompt cleanly so it doesn't stay stuck
      this.pendingQuestion = null;
      this.pendingSos = null;
    }

    // -0.5. Pending Start location response ("Where are you starting from?" -> user names room)
    if (
      this.pendingQuestion === "start" &&
      this.pendingDestSpaceId &&
      !/\b(stop|cancel|remove|focus|sos|nearest exit|sleep|stop listening)\b/.test(norm)
    ) {
      const startB = this.resolveBuilding(venue, null, norm);
      const startFl = startB ? this.resolveFloorChoice(startB, null, null, norm) : undefined;
      const startSp = this.resolveSpace(venue, null, norm, startB?.id, startFl?.id);
      if (startSp) {
        const destId = this.pendingDestSpaceId;
        this.pendingQuestion = null;
        this.pendingDestSpaceId = null;
        return {
          action: "navigate",
          startBuildingId: startSp.buildingId,
          startFloorId: startSp.floorId,
          startSpaceId: startSp.id,
          startSpaceQuery: norm,
          destSpaceId: destId,
          autoStartWalk: true,
          reply: "Starting navigation.",
        };
      }
    }

    // 0. Mid-navigation Resume / Proceed / Continue (also starts a prepared/filled route!)
    if (
      !/\b(?:from|to|nearest|exit|focus|sos)\b/.test(norm) &&
      (((venue.state.isPaused || venue.state.hasPreparedRoute) &&
        (/\b(proceed|resume|continue|go again|keep going|restart|go ahead|start walk|begin walk)\b/.test(norm) ||
          /\b(?:start|resume|continue|begin)\s+(?:the\s+|my\s+)?(?:navigation|nav|route|walk)\b/.test(norm))) ||
        /\b(resume navigation|proceed navigation|continue navigation|resume walk|proceed again)\b/.test(
          norm
        ))
    ) {
      return {
        action: "resume_navigation",
        reply: venue.state.isPaused ? "Resuming navigation from where we paused." : "Starting walk now.",
      };
    }

    // 1. SOS / Stuck intent (highest safety priority; avoid hijacking "help me solve/explain...")
    const isSosPhrase =
      /\b(sos|stuck|trapped|emergency|send alert|rescue)\b/.test(norm) ||
      (/\bhelp me\b/.test(norm) &&
        !/\b(explain|solve|understand|homework|calculate|write|math|physics|chemistry|question|what is|why is|how to|how does)\b/.test(
          norm
        ));
    if (isSosPhrase) {
      const b = this.resolveBuilding(venue, null, norm);
      const fl = b ? this.resolveFloorChoice(b, null, null, norm) : undefined;
      const sp = this.resolveSpace(venue, null, norm, b?.id, fl?.id);
      return {
        action: "send_sos",
        startBuildingId: b?.id || sp?.buildingId || null,
        startFloorId: fl?.id || sp?.floorId || null,
        startSpaceId: sp?.id || null,
        startSpaceQuery: norm,
        sosNotes: `Voice SOS triggered: "${transcript}"`,
        reply: "Sending emergency SOS alert now.",
      };
    }

    // 2. Nearest Safe Exit intent (supports "nearest safe exit from Classroom 153", "from Office 1 to nearest exit", or "from this room")
    if (/\b(nearest\s+(?:safe\s+)?exit|closest\s+(?:safe\s+)?exit|safest\s+exit|safe\s+exit|evacuate|emergency\s+exit|find\s+(?:the\s+)?exit)\b/.test(norm)) {
      const fromClauseMatch = norm.match(
        /\b(?:from|in|at)\s+(.+?)(?:\s+to\s+(?:the\s+)?(?:nearest|closest|safest|safe|emergency)\b.*)?$/
      );
      const rawStartQuery = fromClauseMatch
        ? fromClauseMatch[1].trim()
        : norm
            .replace(/\b(find|show|get|take me to|navigate|start navigation|route|to|the|nearest|closest|safest|safe|emergency|exit|evacuate|please)\b/g, " ")
            .replace(/\s+/g, " ")
            .trim();
      const isHereCue = /\b(this room|current room|current location|here|my room|my location)\b/.test(
        rawStartQuery
      );
      let startB = !isHereCue && rawStartQuery ? this.resolveBuilding(venue, null, rawStartQuery) : undefined;
      let startFl = startB ? this.resolveFloorChoice(startB, null, null, rawStartQuery) : undefined;
      let startSp =
        !isHereCue && rawStartQuery
          ? this.resolveSpace(venue, null, rawStartQuery, startB?.id, startFl?.id)
          : undefined;
      if (!startB && !startSp && !isHereCue) {
        startB = this.resolveBuilding(venue, null, norm);
        startFl = startB ? this.resolveFloorChoice(startB, null, null, norm) : undefined;
        startSp = this.resolveSpace(venue, null, norm, startB?.id, startFl?.id, {
          strictRoomCue: true,
        });
      }
      return {
        action: "find_nearest_exit",
        startBuildingId: startB?.id || startSp?.buildingId || null,
        startFloorId: startFl?.id || startSp?.floorId || null,
        startSpaceId: startSp?.id || null,
        startSpaceQuery: !isHereCue && rawStartQuery ? rawStartQuery : null,
        autoStartWalk: true,
        reply: "Finding nearest safe exit.",
      };
    }

    // 3. Stop / Pause / Full Remove navigation
    if (
      CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(rawNorm) ||
      CampusResQVoiceAssistant.FULL_REMOVE_NAV_RE.test(norm)
    ) {
      return {
        action: "stop_navigation",
        reply: "Navigation removed.",
      };
    }
    if (/\b(pause navigation|pause walk|stop walking|stop everything|stop|pause)\b/.test(norm) || /^okay\b.*\bstop\b/.test(norm)) {
      if (venue.state.isNavigating || venue.state.isPaused) {
        return {
          action: "pause_navigation",
          reply: "Paused. Say proceed to continue.",
        };
      }
      return {
        action: "stop_navigation",
        reply: "Stopped and listening.",
      };
    }

    // 4. Multi-turn Floor response (if Friday previously asked "Which floor?")
    if (
      this.pendingQuestion === "floor" &&
      this.pendingBuildingId &&
      /\b(floor|level|whole|all|1|2)\b/.test(norm) &&
      !/\b(go to|navigate|take me|route|from)\b/.test(norm)
    ) {
      const pendingBuilding = venue.buildings.find((b) => b.id === this.pendingBuildingId);
      if (pendingBuilding) {
        const fl = this.resolveFloorChoice(pendingBuilding, null, null, norm);
        if (fl) {
          return {
            action: "set_floor",
            buildingId: pendingBuilding.id,
            floorId: fl.id,
            reply: fl.note || `Opening ${fl.label} in ${pendingBuilding.name} and zooming in.`,
          };
        }
      }
    }

    // 4c. Fill / Set / Select Start & Destination (prepare route without auto-walking so user can review/proceed)
    const fillBothMatch = norm.match(
      /\b(?:fill|set|select|put|enter|choose|keep)\s+(?:the\s+)?start(?:ing)?(?:\s+location|\s+point|\s+room)?\s+(?:to|at|as)?\s*(.+?)\s+(?:and\s+)?(?:the\s+)?dest(?:ination)?(?:\s+location|\s+point|\s+room)?\s+(?:to|at|as)?\s*(.+)$/
    );
    if (fillBothMatch) {
      const sQuery = fillBothMatch[1].trim();
      const dQuery = fillBothMatch[2].replace(/\band\s+(?:then\s+)?(?:proceed|start|prepare)\b.*$/, "").trim();
      const startCtx = this.resolveBuildingAndFloorContext(venue, null, sQuery, venue.state.focusedBuildingId);
      const startB = startCtx.building;
      const startFl = startCtx.floor;
      const startSp = this.resolveSpace(
        venue,
        null,
        sQuery,
        startB?.id,
        startFl && startFl.id !== "all" ? startFl.id : undefined
      );

      const fallbackDestBId =
        startSp?.buildingId || startB?.id || venue.state.startBuildingId || venue.state.focusedBuildingId;
      const destCtx = this.resolveBuildingAndFloorContext(venue, null, dQuery, fallbackDestBId);
      const destB = destCtx.building;
      const destFl = destCtx.floor;
      const destSp = this.resolveSpace(
        venue,
        null,
        dQuery,
        destB?.id,
        destFl && destFl.id !== "all" ? destFl.id : undefined
      );

      if (startSp || destSp || (destB && destFl)) {
        const autoWalkAfterFill = /\b(?:and\s+(?:then\s+)?(?:proceed|start\s+walk|go\s+now))\b/.test(norm);
        return {
          action: "navigate",
          startBuildingId: startB?.id || startSp?.buildingId || null,
          startFloorId: startFl?.id || startSp?.floorId || null,
          startSpaceId: startSp?.id || null,
          startSpaceQuery: sQuery,
          destBuildingId: destB?.id || destSp?.buildingId || null,
          destFloorId: destFl?.id || destSp?.floorId || null,
          destSpaceId: destSp?.id || null,
          destSpaceQuery: dQuery,
          autoStartWalk: autoWalkAfterFill,
          reply: "Filling your start and destination locations.",
          _matchedLocal: true,
        };
      }
    }

    const fillOnlyDestMatch = norm.match(
      /\b(?:fill|set|select|put|enter|choose)\s+(?:the\s+)?dest(?:ination)?(?:\s+location|\s+point|\s+room)?\s+(?:to|at|as)?\s*(.+)$/
    );
    if (fillOnlyDestMatch) {
      const dQuery = fillOnlyDestMatch[1].trim();
      const destCtx = this.resolveBuildingAndFloorContext(
        venue,
        null,
        dQuery,
        venue.state.startBuildingId || venue.state.focusedBuildingId
      );
      const destB = destCtx.building;
      const destFl = destCtx.floor;
      const destSp = this.resolveSpace(
        venue,
        null,
        dQuery,
        destB?.id,
        destFl && destFl.id !== "all" ? destFl.id : undefined
      );
      if (destSp) {
        return {
          action: "set_destination",
          destBuildingId: destB?.id || destSp.buildingId,
          destFloorId: destFl?.id || destSp.floorId,
          destSpaceId: destSp.id,
          destSpaceQuery: dQuery,
          reply: `Destination filled as ${destSp.name}.`,
        };
      }
    }

    // 5. Navigation / Start->Destination intent (supports both "from X to Y" and "go to / navigate to Y")
    const fromToMatch = norm.match(/\bfrom\s+(.+?)\s+to\s+(.+)$/);
    const navMatch = norm.match(/\b(go to|navigate to|take me to|route to|directions to|want to go to|start navigation to)\b/);
    let leftPart = "";
    let rightPart = "";

    if (fromToMatch) {
      leftPart = fromToMatch[1].trim();
      rightPart = fromToMatch[2].trim();
    } else if (navMatch && navMatch.index !== undefined) {
      leftPart = norm.slice(0, navMatch.index).trim();
      rightPart = norm.slice(navMatch.index + navMatch[0].length).trim();
    }

    if (fromToMatch || navMatch) {
      const startCtx = leftPart
        ? this.resolveBuildingAndFloorContext(venue, null, leftPart, venue.state.focusedBuildingId)
        : {};
      const startB = startCtx.building;
      const startFl = startCtx.floor;
      const startSp = leftPart
        ? this.resolveSpace(
            venue,
            null,
            leftPart,
            startB?.id,
            startFl && startFl.id !== "all" ? startFl.id : undefined
          )
        : undefined;

      const fallbackDestBId =
        startSp?.buildingId || startB?.id || venue.state.startBuildingId || venue.state.focusedBuildingId;
      const destCtx = rightPart
        ? this.resolveBuildingAndFloorContext(venue, null, rightPart, fallbackDestBId)
        : {};
      const destB = destCtx.building;
      const destFl = destCtx.floor;
      const destSp = rightPart
        ? this.resolveSpace(
            venue,
            null,
            rightPart,
            destB?.id,
            destFl && destFl.id !== "all" ? destFl.id : undefined
          )
        : undefined;

      return {
        action: "navigate",
        startBuildingId: startB?.id || startSp?.buildingId || null,
        startFloorId: startFl?.id || startSp?.floorId || null,
        startSpaceId: startSp?.id || null,
        startSpaceQuery: leftPart || null,
        destBuildingId: destB?.id || destSp?.buildingId || null,
        destFloorId: destFl?.id || destSp?.floorId || null,
        destSpaceId: destSp?.id || null,
        destSpaceQuery: rightPart || null,
        autoStartWalk: true,
        reply: "Setting your route and starting voice navigation.",
        _matchedLocal: Boolean(destSp || (destB && (!/\d{2,}/.test(rightPart) || Boolean(destFl)))),
      };
    }

    // 5b. Standalone Start location ("start from posh", "i am in office 1", "set start to porch")
    const onlyStartMatch = norm.match(/\b(?:start\s+from|set\s+start\s+(?:to|at|as)?|i\s+am\s+(?:in|at))\s+(.+)$/);
    if (onlyStartMatch) {
      const startPart = onlyStartMatch[1].trim();
      const startCtx = this.resolveBuildingAndFloorContext(venue, null, startPart, venue.state.focusedBuildingId);
      const startB = startCtx.building;
      const startFl = startCtx.floor;
      const startSp = this.resolveSpace(
        venue,
        null,
        startPart,
        startB?.id,
        startFl && startFl.id !== "all" ? startFl.id : undefined
      );
      if (startSp) {
        const flName = startB?.floors.find((f) => f.id === startSp.floorId)?.name;
        return {
          action: "set_start",
          startBuildingId: startB?.id || startSp.buildingId,
          startFloorId: startFl?.id || startSp.floorId,
          startSpaceId: startSp.id,
          startSpaceQuery: startPart,
          reply: `Start location set to ${startSp.name}${flName ? ` (${flName})` : ""}. Where would you like to go?`,
        };
      }
    }

    // 6. Focus Whole Map / Overview (must run before single-building/room matching)
    if (
      /\b(?:(?:whole|entire|full|complete|all)\s+(?:the\s+)?(?:campus\s+|venue\s+)?(?:map|campus|venue|area|buildings)|all\s+(?:the\s+)?buildings|(?:map|campus|venue)\s+overview|overview(?:\s+map)?|zoom\s+out(?:\s+(?:to\s+)?(?:the\s+)?(?:whole|full|overview|all|map))?|reset\s+(?:camera|zoom|view)|show\s+(?:all|every)\s+building(?:s)?)\b/.test(
        norm
      )
    ) {
      return {
        action: "focus_overview",
        reply: "Showing all buildings on the whole map.",
        _matchedLocal: true,
      };
    }

    // 6b. Focus Room/Space, Building, and/or Floor intent
    const mentionedBuilding = this.resolveBuilding(venue, null, norm);
    const activeBuilding =
      mentionedBuilding ||
      venue.buildings.find((b) => b.id === (this.pendingBuildingId || venue.state.focusedBuildingId)) ||
      venue.buildings[0];
    const mentionedFloor = activeBuilding
      ? this.resolveFloorChoice(activeBuilding, null, null, norm)
      : undefined;

    if (/\b(focus|show|see|open|zoom|find|locate|where is|move|view)\b/.test(norm)) {
      const spMatch = this.resolveSpace(
        venue,
        null,
        norm,
        mentionedBuilding?.id,
        mentionedFloor && mentionedFloor.id !== "all" ? mentionedFloor.id : undefined,
        { strictRoomCue: true }
      );
      if (spMatch) {
        return {
          action: "focus_space",
          buildingId: spMatch.buildingId,
          floorId: spMatch.floorId,
          spaceId: spMatch.id,
          spaceQuery: norm,
          reply: `Focusing on ${spMatch.name}.`,
        };
      }
    }

    if (mentionedBuilding && mentionedFloor) {
      return {
        action: "set_floor",
        buildingId: mentionedBuilding.id,
        floorId: mentionedFloor.id,
        reply:
          mentionedFloor.note ||
          `Showing ${mentionedFloor.label} of ${mentionedBuilding.name}.`,
      };
    }

    if (mentionedBuilding && /\b(focus|show|see|open|zoom|move|view|switch|go)\b/.test(norm)) {
      return {
        action: "focus_building",
        buildingId: mentionedBuilding.id,
        askFloor: true,
        reply: `Focused on ${mentionedBuilding.name}. Which floor would you like to see?`,
      };
    }

    if (mentionedFloor && /\b(floor|level|whole|all|show|see|open|zoom)\b/.test(norm)) {
      return {
        action: "set_floor",
        buildingId: activeBuilding.id,
        floorId: mentionedFloor.id,
        reply:
          mentionedFloor.note ||
          `Opening ${mentionedFloor.label} of ${activeBuilding.name}.`,
      };
    }

    // 7. Wait / Standby / Greetings / Capabilities
    if (/\b(wait|hold on|stand by|pause)\b/.test(norm)) {
      if (venue.state.isNavigating) {
        return {
          action: "pause_navigation",
          reply: "Paused. Say proceed to continue.",
        };
      }
      return {
        action: "chat",
        reply: "Standing by.",
      };
    }
    // Pure standalone greetings only (including repeated "Hello Friday hello Friday" right when mic opens!)
    const hasGreetingToken = /\b(?:hello|hi|hey|good morning|good afternoon|good evening)\b/.test(rawNorm);
    const isPureGreeting =
      hasGreetingToken &&
      /^(?:(?:okay|ok|hey|hi|hello|good morning|good afternoon|good evening|ai|friday|there)\b\s*)+$/.test(
        rawNorm
      );
    if (isPureGreeting) {
      return {
        action: "chat",
        reply: "Hello! I'm Friday. How can I help?",
      };
    }

    if (/\b(?:are you listening|can you hear me|are you there|do you hear me)\b/.test(norm)) {
      return {
        action: "chat",
        reply: "Yes, I am listening. How can I help?",
      };
    }

    if (/^(?:what is your name|who are you|your name)$/.test(norm)) {
      return { action: "chat", reply: "I'm Friday, your CampusResQ navigation assistant." };
    }
    if (/^(?:how are you|how s it going|how are you doing)$/.test(norm)) {
      return { action: "chat", reply: "Doing great and ready to help!" };
    }
    if (/^(?:thank you|thanks|thanks a lot|thank you very much)$/.test(norm)) {
      return { action: "chat", reply: "You're welcome!" };
    }
    if (/^(?:where am i|what is my current location|what is my location|which room am i in)$/.test(norm)) {
      const curId = venue.state.startSpaceId || venue.state.focusedSpaceId;
      const sp = curId ? venue.spaces.find((s) => s.id === curId) : undefined;
      if (sp) {
        const bObj = venue.buildings.find((b) => b.id === sp.buildingId);
        const flName = bObj?.floors.find((f) => f.id === sp.floorId)?.name;
        return {
          action: "chat",
          reply: `You are at ${sp.name}${bObj ? ` in ${bObj.name}` : ""}${flName ? `, ${flName}` : ""}.`,
        };
      }
      return { action: "chat", reply: "Tell me your room name or scan a Room QR code to set your location." };
    }

    if (/^(?:what can you do|anything you want|help|capabilities)$/.test(norm)) {
      return {
        action: "chat",
        reply: "Ask me any question, focus a room or floor, navigate, or send SOS.",
      };
    }

    if (/\b(?:today'?s?\s+date|what(?:'s|\s+is)\s+the\s+date(?:\s+today)?|what\s+date\s+is\s+it|current\s+date)\b/.test(norm)) {
      const d = new Date();
      return {
        action: "chat",
        reply: `Today is ${d.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}.`,
      };
    }
    if (/\b(?:what(?:'s|\s+is)\s+the\s+(?:current\s+)?time|current\s+time|what\s+time\s+is\s+it(?:\s+now)?)\b/.test(norm)) {
      const d = new Date();
      return {
        action: "chat",
        reply: `It is ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })}.`,
      };
    }
    if (/\b(?:what\s+day\s+is\s+(?:it|today)|which\s+day\s+is\s+(?:it|today))\b/.test(norm)) {
      const d = new Date();
      return {
        action: "chat",
        reply: `Today is ${d.toLocaleDateString("en-US", { weekday: "long" })}.`,
      };
    }

    return {
      action: "chat",
      reply: "Didn't catch that. Try a room name or ask any question.",
      _matchedLocal: false,
    };
  }

  private async executeParsedCommand(
    cmd: ParsedAiCommand,
    venue: AiVenueSnapshot
  ): Promise<string> {
    if (cmd.action === "focus_space") {
      if (venue.state.privacyRestricted) {
        return "Guest privacy mode hides confidential rooms. Say where to start and go to navigate.";
      }
      const b = this.resolveBuilding(venue, cmd.buildingId, cmd.buildingQuery);
      const sp = this.resolveSpace(
        venue,
        cmd.spaceId,
        cmd.spaceQuery || cmd.destSpaceQuery || cmd.startSpaceQuery,
        b?.id,
        cmd.floorId || undefined
      );
      if (!sp) {
        return "I couldn't find that room on the map. Please say the room name or number, like Classroom 153 or Staff Room 111.";
      }
      await this.host.focusSpace(sp.id);
      return `Focused on ${sp.name}.`;
    }

    if (cmd.action === "focus_overview") {
      if (typeof this.host.focusOverview === "function") {
        await this.host.focusOverview();
      } else {
        await this.host.setFloorView(undefined, "all");
      }
      this.pendingBuildingId = null;
      this.pendingQuestion = null;
      return "Showing all buildings on the whole map.";
    }

    if (cmd.action === "focus_building") {
      if (venue.state.privacyRestricted) {
        return "Guest privacy mode limits browsing building interiors. Select your start and destination to navigate.";
      }
      const building = this.resolveBuilding(venue, cmd.buildingId, cmd.buildingQuery);
      if (!building) {
        return "Building not found. Try School, Office Building 1, or Waterloo.";
      }
      await this.host.focusBuilding(building.id);
      this.pendingBuildingId = building.id;
      this.pendingQuestion = "floor";

      const floorNames = building.floors.map((f) => f.name).join(", ");
      return `Focused ${building.name}. Which floor — ${floorNames}?`;
    }

    if (cmd.action === "set_floor") {
      if (venue.state.privacyRestricted) {
        return "Guest privacy mode keeps interior floor exploration locked. Say your destination to navigate.";
      }
      const targetBuilding =
        this.resolveBuilding(venue, cmd.buildingId, cmd.buildingQuery) ||
        venue.buildings.find((b) => b.id === (this.pendingBuildingId || venue.state.focusedBuildingId)) ||
        venue.buildings[0];

      const fl = this.resolveFloorChoice(
        targetBuilding,
        cmd.floorId,
        cmd.floorChoice,
        cmd.floorChoice || cmd.floorId || ""
      );
      if (!fl) {
        return `Which floor of ${targetBuilding.name}?`;
      }

      this.pendingBuildingId = targetBuilding.id;
      this.pendingQuestion = null;
      await this.host.setFloorView(targetBuilding.id, fl.id);
      return fl.note || `Opened ${fl.label}.`;
    }

    if (cmd.action === "set_start") {
      const b = this.resolveBuilding(venue, cmd.startBuildingId || cmd.buildingId, cmd.buildingQuery);
      const sp = this.resolveSpace(
        venue,
        cmd.startSpaceId,
        cmd.startSpaceQuery,
        b?.id,
        cmd.startFloorId || undefined
      );
      if (!sp) {
        return "I couldn't find that starting room. Please mention the room name or number, like Classroom 153 or Office 1.";
      }
      this.host.setStartLocation(sp.buildingId, sp.floorId, sp.id);
      const bObj = venue.buildings.find((item) => item.id === sp.buildingId);
      const flName =
        (bObj?.floors.length || 0) >= 2
          ? bObj?.floors.find((f) => f.id === sp.floorId)?.name
          : undefined;
      return `Start location set to ${sp.name}${flName ? ` (${flName})` : ""}. Where would you like to go?`;
    }

    if (cmd.action === "set_destination") {
      if (venue.state.rescuerActive) {
        return "Destination is locked to the SOS victim's location in Rescuer Mode.";
      }
      const destCtx = this.resolveBuildingAndFloorContext(
        venue,
        cmd.destBuildingId || cmd.buildingId,
        cmd.destSpaceQuery || cmd.buildingQuery,
        venue.state.startBuildingId || venue.state.focusedBuildingId
      );
      const b = destCtx.building;
      const flId = cmd.destFloorId || (destCtx.floor && destCtx.floor.id !== "all" ? destCtx.floor.id : undefined);
      const sp = this.resolveSpace(
        venue,
        cmd.destSpaceId,
        cmd.destSpaceQuery,
        b?.id,
        flId
      );
      if (!sp) {
        return "I couldn't find that destination room. Try a room number or professor name like Dr. Smith.";
      }
      this.host.setDestinationLocation(sp.buildingId, sp.floorId, sp.id);
      const bObj = venue.buildings.find((item) => item.id === sp.buildingId);
      const flName =
        (bObj?.floors.length || 0) >= 2
          ? bObj?.floors.find((f) => f.id === sp.floorId)?.name
          : undefined;
      return `Destination filled: ${sp.name}${flName ? ` (${flName})` : ""}. Tap Generate Route or say proceed.`;
    }

    if (cmd.action === "navigate") {
      if (venue.state.rescuerActive) {
        return "Rescuer SOS Mode is active, so the victim's destination stays locked. Please select your building entrance to start rescue navigation.";
      }

      const startCtx = this.resolveBuildingAndFloorContext(
        venue,
        cmd.startBuildingId,
        cmd.startSpaceQuery || null,
        venue.state.focusedBuildingId
      );
      const startB = startCtx.building;
      const startFlId =
        cmd.startFloorId ||
        (startCtx.floor && startCtx.floor.id !== "all" ? startCtx.floor.id : undefined);
      let startSp = this.resolveSpace(
        venue,
        cmd.startSpaceId,
        cmd.startSpaceQuery,
        startB?.id,
        startFlId
      );
      if (!startSp && startB && startFlId && !/\d{2,}/.test(cmd.startSpaceQuery || "")) {
        startSp =
          venue.spaces.find((s) => s.buildingId === startB.id && s.floorId === startFlId) ||
          venue.spaces.find((s) => s.id === startB.defaultStartSpaceId);
      }

      if (startSp) {
        this.host.setStartLocation(startSp.buildingId, startSp.floorId, startSp.id);
      }

      const fallbackDestBId =
        startSp?.buildingId || startB?.id || venue.state.startBuildingId || venue.state.focusedBuildingId;
      const destCtx = this.resolveBuildingAndFloorContext(
        venue,
        cmd.destBuildingId,
        cmd.destSpaceQuery || cmd.buildingQuery,
        fallbackDestBId
      );
      const destB = destCtx.building;
      const destFlId =
        cmd.destFloorId ||
        (destCtx.floor && destCtx.floor.id !== "all" ? destCtx.floor.id : undefined);
      let destSp = this.resolveSpace(
        venue,
        cmd.destSpaceId,
        cmd.destSpaceQuery,
        destB?.id,
        destFlId
      );

      // If user named a destination floor or building without a specific room, pick a room on that exact floor!
      if (!destSp && destB && destFlId) {
        destSp = venue.spaces.find(
          (s) => s.buildingId === destB.id && s.floorId === destFlId && s.name.trim().length > 1
        );
      }
      if (!destSp && destB && destB.defaultStartSpaceId && !/\d{2,}/.test(cmd.destSpaceQuery || "")) {
        destSp = venue.spaces.find((s) => s.id === destB.defaultStartSpaceId);
      }

      if (!destSp) {
        const suggestions = this.suggestRoomsInBuilding(venue, destB?.id, cmd.destSpaceQuery);
        const hint = suggestions.length > 0 ? ` Try ${suggestions.join(", ")}.` : "";
        return `I couldn't find "${cmd.destSpaceQuery || "that destination"}"${destB ? ` in ${destB.name}` : ""}.${hint}`;
      }

      this.host.setDestinationLocation(destSp.buildingId, destSp.floorId, destSp.id);
      const shouldStartWalk = cmd.autoStartWalk !== false;
      // Prepare route & visuals silently first; begin walking & nav speech ONLY after Friday stops talking
      const result = await this.host.generateAndStartNavigation(false);
      const destFloorLabelForNeed =
        (venue.buildings.find((b) => b.id === destSp.buildingId)?.floors.length || 0) >= 2
          ? venue.buildings
              .find((b) => b.id === destSp.buildingId)
              ?.floors.find((f) => f.id === destSp.floorId)?.name
          : undefined;
      if (!result.ok) {
        if (result.needsStart) {
          this.pendingQuestion = "start";
          this.pendingDestSpaceId = destSp.id;
          return `Destination set to ${destSp.name}${destFloorLabelForNeed ? ` (${destFloorLabelForNeed})` : ""}. Where are you starting from?`;
        }
        return result.error || "No safe route available; active hazards block the path.";
      }

      this.pendingQuestion = null;
      this.pendingDestSpaceId = null;
      if (shouldStartWalk) {
        this.pendingPostSpeechAction = () => {
          if (typeof window !== "undefined" && window.innerWidth < 900) {
            this.setExpanded(false);
          }
          if (typeof this.host.startPreparedWalk === "function") {
            this.host.startPreparedWalk();
          } else {
            void this.host.generateAndStartNavigation(true);
          }
        };
      }

      const activeStartSp =
        startSp ||
        venue.spaces.find((s) => s.id === (venue.state.startSpaceId || venue.state.focusedSpaceId));
      const startLabel = activeStartSp?.name || "your current location";
      const getFloorLabel = (bId?: string, fId?: string) =>
        venue.buildings.find((b) => b.id === bId)?.floors.find((f) => f.id === fId)?.name;
      const startFloorLabel = getFloorLabel(activeStartSp?.buildingId, activeStartSp?.floorId);
      const destFloorLabel = getFloorLabel(destSp.buildingId, destSp.floorId);
      const showFloors =
        (startFloorLabel && destFloorLabel && startFloorLabel !== destFloorLabel) ||
        Boolean(destFlId && destFloorLabel);

      return `${shouldStartWalk ? "Route ready" : "Filled"}: ${startLabel}${showFloors && startFloorLabel ? ` (${startFloorLabel})` : ""} to ${destSp.name}${showFloors && destFloorLabel ? ` (${destFloorLabel})` : ""}. ${
        shouldStartWalk ? "Starting now." : "Tap Start Walk or say proceed."
      }`;
    }

    if (cmd.action === "find_nearest_exit") {
      const startQuery = cmd.startSpaceQuery || cmd.spaceQuery;
      const isHereCue =
        !startQuery ||
        /\b(this room|current room|current location|here|my room|my location)\b/i.test(
          startQuery
        );
      if (cmd.startSpaceId || (!isHereCue && startQuery)) {
        const startB = this.resolveBuilding(
          venue,
          cmd.startBuildingId || cmd.buildingId,
          startQuery || cmd.buildingQuery
        );
        const startSp = this.resolveSpace(
          venue,
          cmd.startSpaceId,
          startQuery,
          startB?.id,
          cmd.startFloorId || cmd.floorId || undefined
        );
        if (startSp) {
          this.host.setStartLocation(startSp.buildingId, startSp.floorId, startSp.id);
        }
      }

      const exitRes = await this.host.findNearestSafeExit(false);
      if (exitRes && exitRes.ok === false) {
        return exitRes.error || "No safe route available; hazards block all exits.";
      }

      this.pendingPostSpeechAction = () => {
        if (typeof window !== "undefined" && window.innerWidth < 900) {
          this.setExpanded(false);
        }
        if (typeof this.host.startPreparedWalk === "function") {
          this.host.startPreparedWalk();
        }
      };

      if (exitRes && exitRes.exitName) {
        return `Safe exit: ${exitRes.exitName}. Starting navigation now.`;
      }
      return (cmd as any)._fromGemini && cmd.reply
        ? cmd.reply
        : "Safe exit found. Starting navigation now.";
    }

    if (cmd.action === "pause_navigation") {
      const paused = this.host.pauseNavigation();
      if (!paused) {
        return "No walk active right now.";
      }
      return cmd.reply || "Paused. Say proceed to continue.";
    }

    if (cmd.action === "resume_navigation") {
      const hasPrepared =
        Boolean(venue.state.hasPreparedRoute) ||
        (typeof window !== "undefined" &&
          Array.isArray((window as any).positions) &&
          (window as any).positions.length > 0);
      if (!venue.state.isPaused && !hasPrepared) {
        return "No paused navigation to resume.";
      }
      this.pendingPostSpeechAction = () => {
        if (typeof window !== "undefined" && window.innerWidth < 900) {
          this.setExpanded(false);
        }
        this.host.resumeNavigation();
      };
      return cmd.reply || "Resuming navigation.";
    }

    if (cmd.action === "stop_navigation") {
      this.host.stopNavigation();
      return cmd.reply || "Stopped and listening.";
    }

    if (cmd.action === "send_sos") {
      const b = this.resolveBuilding(venue, cmd.startBuildingId || cmd.buildingId, cmd.buildingQuery);
      const fl = b
        ? this.resolveFloorChoice(b, cmd.startFloorId || cmd.floorId, cmd.floorChoice, null)
        : undefined;
      let sp = this.resolveSpace(
        venue,
        cmd.startSpaceId,
        cmd.startSpaceQuery,
        b?.id,
        fl?.id
      );

      if (!sp && (venue.state.startSpaceId || venue.state.focusedSpaceId)) {
        const curId = venue.state.startSpaceId || venue.state.focusedSpaceId;
        sp = venue.spaces.find((s) => s.id === curId);
      }

      if (sp) {
        this.host.setStartLocation(sp.buildingId, sp.floorId, sp.id);
      }

      const locLabel = sp?.name || b?.name || "your current location";
      this.pendingSos = {
        buildingId: sp?.buildingId || b?.id,
        floorId: sp?.floorId || (fl?.id !== "all" ? fl?.id : undefined),
        spaceId: sp?.id,
        locationLabel: locLabel,
        notes: cmd.sosNotes || "Emergency SOS triggered via CampusResQ Voice AI.",
      };
      this.pendingQuestion = "sos_confirm";
      this.setMood("alert", "Confirm SOS? Say Yes or No");
      return `Send emergency SOS from ${locLabel}? Say yes to confirm or no to cancel.`;
    }

    if (cmd.action === "confirm_sos") {
      const sosPayload = this.pendingSos;
      this.pendingSos = null;
      this.pendingQuestion = null;
      if (!sosPayload) {
        return "No pending SOS to confirm.";
      }

      const sosResult = await this.host.triggerSos({
        buildingId: sosPayload.buildingId,
        floorId: sosPayload.floorId,
        spaceId: sosPayload.spaceId,
        notes: sosPayload.notes,
      });

      this.setMood("alert", `SOS Sent (${sosResult.incidentId || "Active"})`);
      const emailStatus = sosResult.emailStatus;
      if (emailStatus === "sent" || emailStatus === "already_sent") {
        return `SOS response and email sent from ${sosResult.locationName}. Stay safely inside the room.`;
      }
      if (emailStatus === "queued_offline") {
        return `Offline right now. SOS saved from ${sosResult.locationName} and ready for SMS.`;
      }
      if (emailStatus === "not_configured") {
        return `SOS created from ${sosResult.locationName}, but server email is not configured. Copy the SOS link in the panel.`;
      }
      if (emailStatus === "failed") {
        return `SOS created from ${sosResult.locationName}, but email delivery failed. Copy the SOS link in the panel.`;
      }
      return `SOS response sent from ${sosResult.locationName}. Stay safely inside the room.`;
    }

    return cmd.reply;
  }
}
