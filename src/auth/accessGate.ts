import { BuildingChoice } from "../emergency/types";
import { OfflineCampusSnapshot } from "../offline/offlineManager";

export type CampusUserRole =
  | "student"
  | "teacher"
  | "guest"
  | "emergency_exit"
  | "rescuer";

export interface CampusSession {
  role: CampusUserRole;
  email?: string;
  enrollmentId?: string;
  displayName: string;
  issuedAt: number;
  expiresAt: number;
  signature?: string;
  emergencyAction?: {
    type: "safe_exit" | "sos";
    buildingId: string;
    spaceId: string;
    spaceName?: string;
  };
}

const SESSION_STORAGE_KEY = "campusresq_auth_session_v1";
const STUDENT_TEACHER_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (supports offline campus access)
const GUEST_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

// Curated starter rooms for Front-Page Quick Safe Exit / SOS before full map data downloads
const FALLBACK_ROOMS_BY_BUILDING: Record<string, { id: string; name: string }[]> = {
  fs_6878b4d517d37f000bb0c288: [
    { id: "s_19b47305ca7ab742", name: "Office 1" },
    { id: "s_office2_fallback", name: "Office 2" },
    { id: "s_lab_fallback", name: "Lab" },
    { id: "s_break_fallback", name: "Break Room" },
    { id: "s_hall_fallback", name: "Hall" },
  ],
  fs_6878b1ed316caa000b260be2: [
    { id: "s_46b78946d51bd3d8", name: "Classroom 153" },
    { id: "s_class149_fallback", name: "Classroom 149" },
    { id: "s_music_fallback", name: "Music Room 128" },
    { id: "s_meeting_fallback", name: "Meeting Room 110" },
    { id: "s_staff_fallback", name: "Staff Room 111" },
  ],
  fs_687ce890e964ae000bd1b0e2: [
    { id: "s_kitchen_fallback", name: "Kitchen" },
    { id: "s_bedroom_fallback", name: "Bed Room" },
    { id: "s_porch_fallback", name: "Porch" },
  ],
};

export function isValidEmailFormat(email: string): boolean {
  const clean = email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
}

export function isPrivacyRestrictedRole(role?: CampusUserRole | null): boolean {
  return role === "guest" || role === "emergency_exit";
}

export function loadCachedCampusSession(): CampusSession | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CampusSession;
    if (!parsed || !parsed.role || typeof parsed.expiresAt !== "number") return null;
    if (Date.now() > parsed.expiresAt) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveCampusSession(session: CampusSession): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota / private mode
  }
}

export function clearCampusSession(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function extractRoomIdFromQrText(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    const startParam = u.searchParams.get("start") || u.searchParams.get("meet");
    if (startParam) return startParam.trim();
  } catch {
    // Not a full URL
  }
  if (/^[a-zA-Z0-9_-]{4,64}$/.test(trimmed)) return trimmed;
  return null;
}

export async function verifySessionWithBackend(
  backendCandidateUrls: string[],
  payload: { role: "student" | "teacher" | "guest"; email: string; enrollmentId?: string }
): Promise<{ signature?: string; expiresAt?: number }> {
  for (const url of backendCandidateUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal:
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(5000)
            : undefined,
        body: JSON.stringify(payload),
      });
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.includes("application/json")) {
        const data = await res.json();
        if (data?.ok) {
          return { signature: data.token, expiresAt: data.session?.expiresAt };
        }
      }
    } catch {
      // Fallback to local signed-intent session if backend unreachable/offline
    }
  }
  return {};
}

export function renderCampusAccessGate(options: {
  buildings: BuildingChoice[];
  offlineSnapshot: OfflineCampusSnapshot | null;
  authCandidateUrls: string[];
  preselectedStartSpaceId?: string | null;
  cachedSession?: CampusSession | null;
  onOfflineEmergencySos?: (req: {
    buildingId: string;
    buildingName: string;
    spaceId: string;
    spaceName: string;
  }) => Promise<{ ok: boolean; message: string; smsHref?: string }>;
}): Promise<CampusSession> {
  return new Promise((resolve) => {
    const existing = document.getElementById("crqAccessGate");
    if (existing) existing.remove();

    const styleId = "crq-access-gate-styles";
    if (!document.getElementById(styleId)) {
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent = `
        #crqAccessGate {
          position: fixed;
          inset: 0;
          z-index: 20000;
          background: radial-gradient(circle at top right, #1e3a8a 0%, #0f172a 55%, #020617 100%);
          color: #f8fafc;
          overflow-y: auto;
          padding: max(16px, env(safe-area-inset-top, 16px)) 14px max(24px, env(safe-area-inset-bottom, 24px));
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .crq-gate-card {
          width: 100%;
          max-width: 500px;
          background: rgba(15, 23, 42, 0.92);
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 18px;
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
          padding: 20px;
          backdrop-filter: blur(12px);
        }
        .crq-gate-tabs {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 8px;
          margin: 14px 0;
        }
        .crq-gate-tab {
          padding: 10px 8px;
          border-radius: 10px;
          border: 1px solid rgba(148, 163, 184, 0.28);
          background: rgba(30, 41, 59, 0.7);
          color: #cbd5e1;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
          transition: all 0.15s ease;
        }
        .crq-gate-tab.active {
          background: linear-gradient(135deg, #2563eb, #0284c7);
          color: #ffffff;
          border-color: #38bdf8;
          box-shadow: 0 4px 14px rgba(37, 99, 235, 0.35);
        }
        .crq-gate-field {
          margin-bottom: 12px;
        }
        .crq-gate-field label {
          display: block;
          font-size: 12px;
          font-weight: 700;
          color: #cbd5e1;
          margin-bottom: 5px;
        }
        .crq-gate-field input,
        .crq-gate-field select {
          width: 100%;
          padding: 10px 12px;
          border-radius: 10px;
          border: 1px solid rgba(148, 163, 184, 0.35);
          background: #0f172a;
          color: #f8fafc;
          font-size: 14px;
          outline: none;
        }
        .crq-gate-field input:focus,
        .crq-gate-field select:focus {
          border-color: #38bdf8;
        }
        .crq-gate-btn {
          width: 100%;
          padding: 11px 14px;
          border-radius: 10px;
          border: none;
          font-size: 14px;
          font-weight: 800;
          cursor: pointer;
        }
        .crq-gate-emergency-box {
          margin-top: 16px;
          padding: 14px;
          border-radius: 12px;
          background: rgba(127, 29, 29, 0.28);
          border: 1px solid rgba(248, 113, 113, 0.45);
        }
        .crq-gate-role-pills {
          display: flex;
          gap: 8px;
          margin-bottom: 12px;
        }
        .crq-gate-role-pill {
          flex: 1;
          padding: 7px 10px;
          border-radius: 8px;
          border: 1px solid rgba(148, 163, 184, 0.3);
          background: #1e293b;
          color: #cbd5e1;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
        }
        .crq-gate-role-pill.active {
          background: #0ea5e9;
          color: #ffffff;
          border-color: #38bdf8;
        }
      `;
      document.head.appendChild(style);
    }

    const getRoomsForBuilding = (buildingId: string): { id: string; name: string }[] => {
      const snapRooms = (options.offlineSnapshot?.spaces || [])
        .filter((s) => s.buildingId === buildingId)
        .map((s) => ({ id: s.id, name: s.name }));
      if (snapRooms.length > 0) {
        const seen = new Set<string>();
        return snapRooms.filter((r) => {
          const k = r.name.toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      return FALLBACK_ROOMS_BY_BUILDING[buildingId] || [{ id: "", name: "Main Lobby / Entrance" }];
    };

    const gate = document.createElement("div");
    gate.id = "crqAccessGate";
    gate.innerHTML = `
      <div class="crq-gate-card">
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:6px;">
          <div style="width:40px; height:40px; border-radius:12px; background:linear-gradient(135deg,#2563eb,#06b6d4); display:flex; align-items:center; justify-content:center; font-size:20px; flex-shrink:0;">🛡️</div>
          <div>
            <div style="font-size:18px; font-weight:800; letter-spacing:-0.2px;">CampusResQ Access Gate</div>
            <div style="font-size:12px; color:#94a3b8;">Confidential Building Protection &amp; Emergency Safety</div>
          </div>
        </div>

        ${
          options.cachedSession && (options.cachedSession.role === "student" || options.cachedSession.role === "teacher")
            ? `<button type="button" id="crqGateResumeBtn" class="crq-gate-btn" style="margin:10px 0 4px; background:rgba(16,185,129,0.2); border:1px solid rgba(16,185,129,0.55); color:#a7f3d0; font-size:13px; text-align:left; display:flex; justify-content:space-between; align-items:center;">
                 <span>✅ Continue as ${options.cachedSession.displayName}</span>
                 <span style="font-size:12px;">Enter Map →</span>
               </button>`
            : ""
        }

        <div class="crq-gate-tabs">
          <button type="button" id="crqTabMember" class="crq-gate-tab active">🎓 Student / Teacher</button>
          <button type="button" id="crqTabGuest" class="crq-gate-tab">🪪 Guest (Email Only)</button>
        </div>

        <div id="crqPanelMember">
          <div class="crq-gate-role-pills">
            <button type="button" id="crqRoleStudentBtn" class="crq-gate-role-pill active">Student</button>
            <button type="button" id="crqRoleTeacherBtn" class="crq-gate-role-pill">Teacher / Faculty</button>
          </div>
          <div class="crq-gate-field">
            <label for="crqMemberEmail">Google College Email ID</label>
            <input id="crqMemberEmail" type="email" autocomplete="email" placeholder="e.g. name@college.edu" />
          </div>
          <div class="crq-gate-field">
            <label id="crqEnrollmentLabel" for="crqMemberEnrollment">Enrollment Number</label>
            <input id="crqMemberEnrollment" type="text" placeholder="e.g. 22CS1045" />
          </div>
          <div id="crqMemberErr" style="display:none; color:#fca5a5; font-size:12px; margin-bottom:10px; font-weight:600;"></div>
          <button type="button" id="crqMemberSubmitBtn" class="crq-gate-btn" style="background:linear-gradient(135deg,#2563eb,#0284c7); color:#fff;">
            Verify &amp; Open Full Campus Map
          </button>
          <div style="font-size:11px; color:#94a3b8; margin-top:8px;">
            Full buildings, all floors, Voice AI &amp; hazards unlock. Session saves locally for offline campus access.
          </div>
        </div>

        <div id="crqPanelGuest" style="display:none;">
          <div class="crq-gate-field">
            <label for="crqGuestEmail">Guest Email ID</label>
            <input id="crqGuestEmail" type="email" autocomplete="email" placeholder="visitor@example.com" />
          </div>
          <div style="background:rgba(14,165,233,0.12); border:1px solid rgba(56,189,248,0.3); border-radius:9px; padding:9px 11px; font-size:12px; color:#bae6fd; margin-bottom:12px; line-height:1.45;">
            🔒 <b>Privacy Mode:</b> Confidential interior rooms stay hidden. You can select or ask Friday AI for your route and see only the walking path, corridor, and key turn landmark names.
          </div>
          <div id="crqGuestErr" style="display:none; color:#fca5a5; font-size:12px; margin-bottom:10px; font-weight:600;"></div>
          <button type="button" id="crqGuestSubmitBtn" class="crq-gate-btn" style="background:linear-gradient(135deg,#0ea5e9,#0284c7); color:#fff;">
            Sign In with Email &amp; Navigate
          </button>
        </div>

        <div class="crq-gate-emergency-box">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
            <div style="font-size:13px; font-weight:800; color:#fecaca;">🚨 Instant Emergency SOS &amp; Safe Exit</div>
            <button type="button" id="crqFrontQrScanBtn" style="background:rgba(15,23,42,0.85); color:#bae6fd; border:1px solid rgba(56,189,248,0.45); border-radius:8px; padding:5px 9px; font-size:11px; font-weight:700; cursor:pointer;">📷 Scan Room QR</button>
          </div>
          <div style="font-size:11px; color:#fca5a5; margin-bottom:10px;">No login needed in an emergency — choose your building and current room:</div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:10px;">
            <div class="crq-gate-field" style="margin:0;">
              <label for="crqFrontEmBuilding">Building</label>
              <select id="crqFrontEmBuilding"></select>
            </div>
            <div class="crq-gate-field" style="margin:0;">
              <label for="crqFrontEmRoom">Current Room</label>
              <select id="crqFrontEmRoom"></select>
            </div>
          </div>
          <div id="crqFrontQrArea" style="display:none; background:#0f172a; border:1px solid #334155; border-radius:10px; padding:10px; margin-bottom:10px;">
            <div id="crqFrontQrStatus" style="font-size:11px; color:#bae6fd; margin-bottom:6px;">Starting camera scanner...</div>
            <video id="crqFrontQrVideo" autoplay playsinline muted style="width:100%; max-height:160px; border-radius:8px; display:none; object-fit:cover;"></video>
            <div style="display:flex; gap:6px; margin-top:6px;">
              <input id="crqFrontQrPaste" type="text" placeholder="Or paste scanned QR link / room ID..." style="flex:1; padding:7px 9px; border-radius:8px; border:1px solid #334155; background:#1e293b; color:#fff; font-size:12px;" />
              <button type="button" id="crqFrontQrApply" style="background:#0ea5e9; color:#fff; border:none; border-radius:8px; padding:7px 10px; font-size:12px; font-weight:700; cursor:pointer;">Use</button>
              <button type="button" id="crqFrontQrStop" style="background:#334155; color:#fff; border:none; border-radius:8px; padding:7px 10px; font-size:12px; cursor:pointer;">Close</button>
            </div>
          </div>
          <div id="crqFrontEmStatus" style="display:none; background:rgba(15,23,42,0.85); border-radius:8px; padding:9px 10px; font-size:12px; margin-bottom:10px; line-height:1.45;"></div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
            <button type="button" id="crqFrontSafeExitBtn" class="crq-gate-btn" style="background:#16a34a; color:#fff; font-size:13px; padding:10px 8px;">
              🛡️ Find Safe Exit
            </button>
            <button type="button" id="crqFrontSosBtn" class="crq-gate-btn" style="background:#dc2626; color:#fff; font-size:13px; padding:10px 8px;">
              🆘 Send SOS Alert
            </button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(gate);

    let selectedMemberRole: "student" | "teacher" = "student";
    let qrStream: MediaStream | null = null;
    let qrRafId = 0;

    const stopQrScanner = () => {
      if (qrRafId) cancelAnimationFrame(qrRafId);
      qrRafId = 0;
      if (qrStream) {
        qrStream.getTracks().forEach((t) => t.stop());
        qrStream = null;
      }
      const video = gate.querySelector("#crqFrontQrVideo") as HTMLVideoElement | null;
      if (video) {
        video.srcObject = null;
        video.style.display = "none";
      }
    };

    const cleanupAndResolve = (session: CampusSession) => {
      stopQrScanner();
      gate.remove();
      resolve(session);
    };

    gate.querySelector("#crqGateResumeBtn")?.addEventListener("click", () => {
      if (options.cachedSession) {
        cleanupAndResolve(options.cachedSession);
      }
    });

    const tabMember = gate.querySelector("#crqTabMember") as HTMLButtonElement;
    const tabGuest = gate.querySelector("#crqTabGuest") as HTMLButtonElement;
    const panelMember = gate.querySelector("#crqPanelMember") as HTMLDivElement;
    const panelGuest = gate.querySelector("#crqPanelGuest") as HTMLDivElement;

    tabMember.addEventListener("click", () => {
      tabMember.classList.add("active");
      tabGuest.classList.remove("active");
      panelMember.style.display = "block";
      panelGuest.style.display = "none";
    });
    tabGuest.addEventListener("click", () => {
      tabGuest.classList.add("active");
      tabMember.classList.remove("active");
      panelGuest.style.display = "block";
      panelMember.style.display = "none";
    });

    const roleStudentBtn = gate.querySelector("#crqRoleStudentBtn") as HTMLButtonElement;
    const roleTeacherBtn = gate.querySelector("#crqRoleTeacherBtn") as HTMLButtonElement;
    const enrollLabel = gate.querySelector("#crqEnrollmentLabel") as HTMLLabelElement;
    const enrollInput = gate.querySelector("#crqMemberEnrollment") as HTMLInputElement;

    roleStudentBtn.addEventListener("click", () => {
      selectedMemberRole = "student";
      roleStudentBtn.classList.add("active");
      roleTeacherBtn.classList.remove("active");
      enrollLabel.textContent = "Enrollment Number";
      enrollInput.placeholder = "e.g. 22CS1045";
    });
    roleTeacherBtn.addEventListener("click", () => {
      selectedMemberRole = "teacher";
      roleTeacherBtn.classList.add("active");
      roleStudentBtn.classList.remove("active");
      enrollLabel.textContent = "Faculty / Employee ID";
      enrollInput.placeholder = "e.g. FAC-2041";
    });

    // Populate Front-Page Emergency Building & Room dropdowns
    const emBuildingSel = gate.querySelector("#crqFrontEmBuilding") as HTMLSelectElement;
    const emRoomSel = gate.querySelector("#crqFrontEmRoom") as HTMLSelectElement;

    options.buildings.forEach((b) => {
      const opt = document.createElement("option");
      opt.value = b.id;
      opt.textContent = b.shortName || b.name;
      emBuildingSel.appendChild(opt);
    });

    const refreshEmRooms = (targetRoomId?: string) => {
      emRoomSel.innerHTML = "";
      const rooms = getRoomsForBuilding(emBuildingSel.value);
      rooms.forEach((r) => {
        const opt = document.createElement("option");
        opt.value = r.id;
        opt.textContent = r.name;
        emRoomSel.appendChild(opt);
      });
      if (targetRoomId && rooms.some((r) => r.id === targetRoomId)) {
        emRoomSel.value = targetRoomId;
      }
    };

    if (options.preselectedStartSpaceId) {
      const snapMatch = options.offlineSnapshot?.spaces.find(
        (s) => s.id === options.preselectedStartSpaceId
      );
      if (snapMatch) {
        emBuildingSel.value = snapMatch.buildingId;
        refreshEmRooms(snapMatch.id);
      } else {
        refreshEmRooms();
      }
    } else {
      refreshEmRooms();
    }

    emBuildingSel.addEventListener("change", () => refreshEmRooms());

    // QR Scanner support on Front Page
    const qrArea = gate.querySelector("#crqFrontQrArea") as HTMLDivElement;
    const qrStatus = gate.querySelector("#crqFrontQrStatus") as HTMLDivElement;
    const qrVideo = gate.querySelector("#crqFrontQrVideo") as HTMLVideoElement;
    const qrPaste = gate.querySelector("#crqFrontQrPaste") as HTMLInputElement;

    const applyScannedSpaceId = (raw: string) => {
      const spaceId = extractRoomIdFromQrText(raw);
      if (!spaceId) {
        qrStatus.textContent = "Could not detect a valid room ID from that QR/link.";
        return false;
      }
      const match = options.offlineSnapshot?.spaces.find((s) => s.id === spaceId);
      if (match) {
        emBuildingSel.value = match.buildingId;
        refreshEmRooms(match.id);
        qrStatus.textContent = `✅ Room selected: ${match.name}`;
      } else {
        const customOpt = document.createElement("option");
        customOpt.value = spaceId;
        customOpt.textContent = spaceId;
        emRoomSel.appendChild(customOpt);
        emRoomSel.value = spaceId;
        qrStatus.textContent = `✅ Room QR loaded (${spaceId})`;
      }
      stopQrScanner();
      return true;
    };

    gate.querySelector("#crqFrontQrScanBtn")?.addEventListener("click", async () => {
      qrArea.style.display = "block";
      const Detector = (window as any).BarcodeDetector;
      if (!navigator.mediaDevices?.getUserMedia || !Detector) {
        qrStatus.textContent = "Live camera QR detector unsupported in this browser — paste QR link or room ID below.";
        return;
      }
      try {
        qrStatus.textContent = "Point camera at a CampusResQ Room QR code...";
        qrStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
        });
        qrVideo.srcObject = qrStream;
        qrVideo.style.display = "block";
        const detector = new Detector({ formats: ["qr_code"] });
        const tick = async () => {
          if (!qrStream) return;
          try {
            const codes = await detector.detect(qrVideo);
            if (codes?.length > 0 && codes[0].rawValue) {
              if (applyScannedSpaceId(codes[0].rawValue)) return;
            }
          } catch {}
          qrRafId = requestAnimationFrame(() => void tick());
        };
        qrRafId = requestAnimationFrame(() => void tick());
      } catch {
        qrStatus.textContent = "Camera permission unavailable. Paste the QR link or room ID below.";
      }
    });

    gate.querySelector("#crqFrontQrApply")?.addEventListener("click", () => {
      applyScannedSpaceId(qrPaste.value);
    });
    gate.querySelector("#crqFrontQrStop")?.addEventListener("click", () => {
      stopQrScanner();
      qrArea.style.display = "none";
    });

    // Student / Teacher submission
    const memberEmailEl = gate.querySelector("#crqMemberEmail") as HTMLInputElement;
    const memberErrEl = gate.querySelector("#crqMemberErr") as HTMLDivElement;
    const memberBtn = gate.querySelector("#crqMemberSubmitBtn") as HTMLButtonElement;

    memberBtn.addEventListener("click", async () => {
      const email = memberEmailEl.value.trim();
      const enrollmentId = enrollInput.value.trim();
      if (!isValidEmailFormat(email)) {
        memberErrEl.textContent = "Please enter a valid Google college email ID.";
        memberErrEl.style.display = "block";
        return;
      }
      if (enrollmentId.length < 3) {
        memberErrEl.textContent = `Please enter your ${selectedMemberRole === "teacher" ? "Faculty / Employee ID" : "Enrollment Number"}.`;
        memberErrEl.style.display = "block";
        return;
      }
      memberErrEl.style.display = "none";
      memberBtn.disabled = true;
      memberBtn.textContent = "Verifying...";

      const authRes = await verifySessionWithBackend(options.authCandidateUrls, {
        role: selectedMemberRole,
        email,
        enrollmentId,
      });
      const now = Date.now();
      const session: CampusSession = {
        role: selectedMemberRole,
        email,
        enrollmentId,
        displayName: `${selectedMemberRole === "teacher" ? "Faculty" : "Student"} (${enrollmentId})`,
        issuedAt: now,
        expiresAt: authRes.expiresAt || now + STUDENT_TEACHER_TTL_MS,
        signature: authRes.signature,
      };
      saveCampusSession(session);
      cleanupAndResolve(session);
    });

    // Guest submission (Email only)
    const guestEmailEl = gate.querySelector("#crqGuestEmail") as HTMLInputElement;
    const guestErrEl = gate.querySelector("#crqGuestErr") as HTMLDivElement;
    const guestBtn = gate.querySelector("#crqGuestSubmitBtn") as HTMLButtonElement;

    guestBtn.addEventListener("click", async () => {
      const email = guestEmailEl.value.trim();
      if (!isValidEmailFormat(email)) {
        guestErrEl.textContent = "Please enter a valid email address to continue.";
        guestErrEl.style.display = "block";
        return;
      }
      guestErrEl.style.display = "none";
      guestBtn.disabled = true;
      guestBtn.textContent = "Opening Guest Map...";

      const authRes = await verifySessionWithBackend(options.authCandidateUrls, {
        role: "guest",
        email,
      });
      const now = Date.now();
      const session: CampusSession = {
        role: "guest",
        email,
        displayName: `Guest (${email})`,
        issuedAt: now,
        expiresAt: authRes.expiresAt || now + GUEST_TTL_MS,
        signature: authRes.signature,
      };
      saveCampusSession(session);
      cleanupAndResolve(session);
    });

    // Front-page Quick Safe Exit
    gate.querySelector("#crqFrontSafeExitBtn")?.addEventListener("click", () => {
      const bId = emBuildingSel.value;
      const spId = emRoomSel.value;
      const spName = emRoomSel.options[emRoomSel.selectedIndex]?.textContent || "Current Room";
      const now = Date.now();
      cleanupAndResolve({
        role: "emergency_exit",
        displayName: "Emergency Safe Exit",
        issuedAt: now,
        expiresAt: now + GUEST_TTL_MS,
        emergencyAction: {
          type: "safe_exit",
          buildingId: bId,
          spaceId: spId,
          spaceName: spName,
        },
      });
    });

    // Front-page Quick SOS
    const emStatusEl = gate.querySelector("#crqFrontEmStatus") as HTMLDivElement;
    const frontSosBtn = gate.querySelector("#crqFrontSosBtn") as HTMLButtonElement;
    frontSosBtn.addEventListener("click", async () => {
      const bId = emBuildingSel.value;
      const bName = emBuildingSel.options[emBuildingSel.selectedIndex]?.textContent || "Campus Building";
      const spId = emRoomSel.value;
      const spName = emRoomSel.options[emRoomSel.selectedIndex]?.textContent || "Current Room";

      if (typeof navigator !== "undefined" && !navigator.onLine && options.onOfflineEmergencySos) {
        frontSosBtn.disabled = true;
        frontSosBtn.textContent = "Queueing Offline SOS...";
        const res = await options.onOfflineEmergencySos({
          buildingId: bId,
          buildingName: bName,
          spaceId: spId,
          spaceName: spName,
        });
        frontSosBtn.disabled = false;
        frontSosBtn.textContent = "🆘 Send SOS Alert";
        emStatusEl.style.display = "block";
        emStatusEl.innerHTML = `
          <div style="color:#fecaca; font-weight:700; margin-bottom:6px;">${res.message}</div>
          ${
            res.smsHref
              ? `<a href="${res.smsHref}" style="display:inline-flex; align-items:center; gap:6px; background:#16a34a; color:#fff; text-decoration:none; padding:7px 12px; border-radius:8px; font-weight:700;">📩 Send Offline SMS SOS</a>`
              : ""
          }
        `;
        return;
      }

      const now = Date.now();
      cleanupAndResolve({
        role: "emergency_exit",
        displayName: "Emergency SOS Beacon",
        issuedAt: now,
        expiresAt: now + GUEST_TTL_MS,
        emergencyAction: {
          type: "sos",
          buildingId: bId,
          spaceId: spId,
          spaceName: spName,
        },
      });
    });
  });
}
