export interface OfflineBuildingSummary {
  id: string;
  name: string;
  shortName: string;
  floors: { id: string; label: string }[];
}

export interface OfflineSpaceNode {
  id: string;
  name: string;
  buildingId: string;
  floorId: string;
  floorLabel: string;
  lat: number;
  lng: number;
}

export interface OfflineExitNode {
  id: string;
  name: string;
  buildingId: string;
  floorId: string;
  floorLabel: string;
  isEmergencyExit: boolean;
  lat: number;
  lng: number;
}

export interface OfflineCampusSnapshot {
  savedAt: string;
  buildings: OfflineBuildingSummary[];
  spaces: OfflineSpaceNode[];
  exits: OfflineExitNode[];
}

export interface QueuedSosEmailPayload {
  incidentId: string;
  sosUrl: string;
  victimLocation?: string;
  victimBuilding?: string;
  victimFloor?: string;
  victimCoordinates?: { latitude: number; longitude: number };
  timeReported?: string;
  hazardsCount?: number;
  queuedAt: string;
}

const OFFLINE_SNAPSHOT_KEY = "campusresq-offline-campus-v1";
const OFFLINE_SOS_QUEUE_KEY = "campusresq-offline-sos-queue-v1";

export function registerCampusOfflineWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (typeof window === "undefined") return;
  try {
    const swUrl = new URL("/sw.js", window.location.origin).href;
    navigator.serviceWorker.register(swUrl).catch(() => {
      // Non-fatal in environments blocking service workers
    });
  } catch {
    // Ignore
  }
}

export function saveCampusOfflineSnapshot(snapshot: OfflineCampusSnapshot): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(OFFLINE_SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore quota / private mode issues
  }
}

export function loadCampusOfflineSnapshot(): OfflineCampusSnapshot | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(OFFLINE_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.spaces) || !Array.isArray(parsed.exits)) {
      return null;
    }
    return parsed as OfflineCampusSnapshot;
  } catch {
    return null;
  }
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function compassDirection(lat1: number, lon1: number, lat2: number, lon2: number): string {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  const brng = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  const dirs = ["North", "Northeast", "East", "Southeast", "South", "Southwest", "West", "Northwest"];
  return dirs[Math.round(brng / 45) % 8];
}

export function findOfflineSafeExitRoute(
  snapshot: OfflineCampusSnapshot,
  startIdOrName: string
): {
  start: OfflineSpaceNode;
  exit: OfflineExitNode;
  distanceMeters: number;
  direction: string;
  steps: string[];
} | null {
  const q = startIdOrName.trim().toLowerCase();
  const start =
    snapshot.spaces.find((s) => s.id === startIdOrName) ||
    snapshot.spaces.find((s) => s.name.toLowerCase() === q) ||
    snapshot.spaces.find((s) => s.name.toLowerCase().includes(q));
  if (!start || snapshot.exits.length === 0) return null;

  const sameBuilding = snapshot.exits.filter((e) => e.buildingId === start.buildingId);
  const pool = sameBuilding.length > 0 ? sameBuilding : snapshot.exits;

  let bestExit = pool[0];
  let bestDist = Infinity;
  for (const ex of pool) {
    const d = haversineMeters(start.lat, start.lng, ex.lat, ex.lng);
    if (d < bestDist) {
      bestDist = d;
      bestExit = ex;
    }
  }

  const roundedDist = Math.max(5, Math.round(bestDist));
  const dir = compassDirection(start.lat, start.lng, bestExit.lat, bestExit.lng);
  const needsStairs =
    start.floorId !== bestExit.floorId ||
    /\b(?:2|3|4|upper|second|third)\b/i.test(start.floorLabel);

  const steps: string[] = [
    `Exit ${start.name} (${start.floorLabel}) into the main corridor.`,
    ...(needsStairs
      ? [`Use the nearest marked emergency staircase down to ${bestExit.floorLabel || "Ground Floor"} (avoid elevators).`]
      : []),
    `Head ${dir} (~${roundedDist}m) toward ${bestExit.name}.`,
    `Exit building safely through ${bestExit.name} to exterior assembly area.`,
  ];

  return {
    start,
    exit: bestExit,
    distanceMeters: roundedDist,
    direction: dir,
    steps,
  };
}

export function getQueuedSosList(): QueuedSosEmailPayload[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(OFFLINE_SOS_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getQueuedSosCount(): number {
  return getQueuedSosList().length;
}

export function queueOfflineSos(
  payload: Omit<QueuedSosEmailPayload, "queuedAt">
): number {
  const list = getQueuedSosList();
  if (!list.some((item) => item.incidentId === payload.incidentId)) {
    list.push({ ...payload, queuedAt: new Date().toISOString() });
    try {
      localStorage.setItem(OFFLINE_SOS_QUEUE_KEY, JSON.stringify(list));
    } catch {
      // Ignore storage error
    }
  }
  return list.length;
}

export async function flushQueuedSosQueue(
  sendFn: (payload: QueuedSosEmailPayload) => Promise<{ success: boolean; status: string }>
): Promise<{ flushed: number; remaining: number }> {
  const list = getQueuedSosList();
  if (list.length === 0) return { flushed: 0, remaining: 0 };

  const remaining: QueuedSosEmailPayload[] = [];
  let flushed = 0;

  for (const item of list) {
    try {
      const res = await sendFn(item);
      if (res.success || res.status === "sent" || res.status === "already_sent") {
        flushed++;
      } else {
        remaining.push(item);
      }
    } catch {
      remaining.push(item);
    }
  }

  try {
    localStorage.setItem(OFFLINE_SOS_QUEUE_KEY, JSON.stringify(remaining));
  } catch {
    // Ignore storage error
  }

  return { flushed, remaining: remaining.length };
}

export function buildOfflineSmsSosHref(opts: {
  incidentId: string;
  locationName: string;
  buildingName?: string;
  floorName?: string;
  coordinates?: { latitude: number; longitude: number };
  notes?: string;
}): string {
  const coordText = opts.coordinates
    ? ` GPS: ${opts.coordinates.latitude.toFixed(5)},${opts.coordinates.longitude.toFixed(5)}`
    : "";
  const body = [
    `CAMPUSRESQ SOS [${opts.incidentId}]`,
    `Location: ${opts.locationName}`,
    opts.buildingName ? `Building: ${opts.buildingName}` : "",
    opts.floorName ? `Floor: ${opts.floorName}` : "",
    coordText.trim(),
    opts.notes ? `Note: ${opts.notes.slice(0, 90)}` : "Need immediate rescue.",
  ]
    .filter(Boolean)
    .join(" | ");
  return `sms:?body=${encodeURIComponent(body)}`;
}
