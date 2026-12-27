/** Cities, delivery localities and the delivery ETA model. */

export interface Locality {
  name: string;
  lat: number;
  lng: number;
}

export const CITIES: Record<string, { center: Locality; localities: Locality[] }> = {
  Bengaluru: {
    center: { name: "MG Road", lat: 12.968, lng: 77.5871 },
    localities: [
      { name: "MG Road", lat: 12.968, lng: 77.5871 },
      { name: "Indiranagar", lat: 12.9719, lng: 77.6412 },
      { name: "Koramangala", lat: 12.9352, lng: 77.6245 },
      { name: "Malleshwaram", lat: 13.0031, lng: 77.5643 },
    ],
  },
  Mumbai: {
    center: { name: "Dadar", lat: 19.059, lng: 72.8782 },
    localities: [
      { name: "Dadar", lat: 19.059, lng: 72.8782 },
      { name: "Bandra West", lat: 19.0596, lng: 72.8295 },
      { name: "Andheri East", lat: 19.1136, lng: 72.8697 },
      { name: "Lower Parel", lat: 18.998, lng: 72.8302 },
    ],
  },
  Delhi: {
    center: { name: "Connaught Place", lat: 28.6225, lng: 77.2146 },
    localities: [
      { name: "Connaught Place", lat: 28.6225, lng: 77.2146 },
      { name: "Karol Bagh", lat: 28.6519, lng: 77.1909 },
      { name: "Lajpat Nagar", lat: 28.5677, lng: 77.2433 },
      { name: "Hauz Khas", lat: 28.5494, lng: 77.2001 },
    ],
  },
  Hyderabad: {
    center: { name: "Abids", lat: 17.3892, lng: 78.4804 },
    localities: [
      { name: "Abids", lat: 17.3892, lng: 78.4804 },
      { name: "Banjara Hills", lat: 17.4156, lng: 78.4347 },
      { name: "Secunderabad", lat: 17.4399, lng: 78.4983 },
      { name: "Hitech City", lat: 17.4435, lng: 78.3772 },
    ],
  },
  Chennai: {
    center: { name: "Egmore", lat: 13.0689, lng: 80.2747 },
    localities: [
      { name: "Egmore", lat: 13.0689, lng: 80.2747 },
      { name: "T Nagar", lat: 13.0418, lng: 80.2341 },
      { name: "Adyar", lat: 13.0012, lng: 80.2565 },
      { name: "Anna Nagar", lat: 13.085, lng: 80.2101 },
    ],
  },
  Pune: {
    center: { name: "Shivajinagar", lat: 18.5116, lng: 73.8745 },
    localities: [
      { name: "Shivajinagar", lat: 18.5116, lng: 73.8745 },
      { name: "Koregaon Park", lat: 18.5362, lng: 73.893 },
      { name: "Kothrud", lat: 18.5074, lng: 73.8077 },
      { name: "Viman Nagar", lat: 18.5679, lng: 73.9143 },
    ],
  },
};

export const CITY_NAMES = Object.keys(CITIES);

/** Case-insensitive match, with a few common aliases. */
export function normalizeCity(input: string | undefined | null): string | null {
  if (!input) return null;
  const v = input.trim().toLowerCase();
  const aliases: Record<string, string> = {
    bangalore: "Bengaluru",
    bengaluru: "Bengaluru",
    blr: "Bengaluru",
    bombay: "Mumbai",
    mumbai: "Mumbai",
    delhi: "Delhi",
    "new delhi": "Delhi",
    hyderabad: "Hyderabad",
    madras: "Chennai",
    chennai: "Chennai",
    pune: "Pune",
    poona: "Pune",
  };
  return aliases[v] ?? null;
}

const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** Average rider speed in city traffic and the fixed pickup/handover overhead. */
export const RIDER_SPEED_KMPH = 20;
export const HANDOVER_MINUTES = 5;
export const MAX_DELIVERY_KM = 15;

export function travelMinutes(distanceKm: number): number {
  return Math.round(HANDOVER_MINUTES + (distanceKm / RIDER_SPEED_KMPH) * 60);
}

/** Delivery ETA = prep time + distance-based travel time. */
export function deliveryEta(prepMinutes: number, distanceKm: number): number {
  return prepMinutes + travelMinutes(distanceKm);
}

/** Is "HH:MM-HH:MM" open at the given IST time? Handles windows that cross midnight. */
export function isWithinHours(openHours: string, at = new Date()): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(openHours);
  if (!m) return true;
  const ist = new Date(at.getTime() + 5.5 * 3600 * 1000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = Number(m[1]) * 60 + Number(m[2]);
  const close = Number(m[3]) * 60 + Number(m[4]);
  return open <= close ? minutes >= open && minutes < close : minutes >= open || minutes < close;
}
