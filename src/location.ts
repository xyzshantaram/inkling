// Looks up a shared WhatsApp location pin: what's at those coordinates, from OpenStreetMap's Nominatim.
// Only the coordinates are sent, never anything else about the person, and it's a single request.

export type Located = {
  /** "12 KG 7 Ave", or the neighbourhood when there's no street. */
  address?: string;
  postcode?: string;
  city?: string;
  /** ISO-3166 alpha-2. */
  country?: string;
  /** The place in a few words, for the chat. */
  label: string;
};

export async function locate(lat: number, lon: number): Promise<Located | undefined> {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat}&lon=${lon}`, {
      headers: { "user-agent": "inkling/1.0 (personal WhatsApp assistant)" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return;
    const body = (await res.json()) as { address?: Record<string, string>; display_name?: string };
    const a = body.address ?? {};
    const street = [a.house_number, a.road].filter(Boolean).join(" ");
    const address = street || a.neighbourhood || a.suburb;
    const city = a.city ?? a.town ?? a.village ?? a.municipality ?? a.county;
    const label = body.display_name ? `near ${body.display_name.split(", ").slice(0, 4).join(", ")}` : "";
    if (!label && !city && !a.postcode) return;
    return {
      ...(address ? { address } : {}),
      ...(city ? { city } : {}),
      ...(a.postcode ? { postcode: a.postcode.toUpperCase() } : {}),
      ...(a.country_code ? { country: a.country_code.toUpperCase() } : {}),
      label,
    };
  } catch {
    return;
  }
}
