#!/usr/bin/env node
// Wächter: prüft jeden Morgen alle Seiten aus seiten.json von außen, so wie ein Besucher sie sieht.
//
//   node pruefen.mjs                     alle Seiten aus seiten.json
//   node pruefen.mjs --nur naillery      nur Seiten, deren Name das Wort enthält
//   node pruefen.mjs --datei andere.json eine andere Liste (zum Ausprobieren)
//
// Geprüft wird nur lesend: Kein Formular wird abgeschickt, keine Buchung angelegt. Zwei Sicherungen:
//   1. Schritte klicken nie einen Knopf, dessen Text nach Absenden klingt (KLICK_VERBOTEN), und nie den Knopf, der
//      am Ende nur auf Dasein geprüft wird.
//   2. Der Browser lässt keine schreibende Anfrage hinaus (schutz()): Erlaubt sind Lesen (GET, HEAD, OPTIONS) und
//      lesende Datenbank-Abrufe von Supabase (POST auf /rest/v1/rpc/<name>, solange der Name nicht nach Schreiben
//      klingt) sowie, was eine Seite unter „erlauben“ ausdrücklich freigibt (nur lesende Abrufe!). Alles andere wird abgebrochen und im Bericht als „gesperrt“ gezählt, auch Zugriffszähler.
//
// Einzige Ausnahme vom Nur-Lesen: die Probebuchung („probe“ in seiten.json, Wächter Stufe 2, Leon 12.12.2026 „6A“).
// Der Wächter schickt dabei nur einen POST an die Probe-Adresse des Projekts. Das Projekt bucht selbst im Prüfbetrieb,
// sagt ab, räumt auf und meldet, ob etwas liegen blieb. Der Browser bleibt dabei aus dem Spiel.
//
// Ergebnis: ergebnis/bericht.md (auch in der Zusammenfassung des GitHub-Laufs), ergebnis/ergebnis.json,
// bei Fehlern ein Bildschirmfoto je Fehler in ergebnis/bilder/. Exit 1, sobald eine Prüfung rot ist.
import { chromium } from "playwright";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WURZEL = path.dirname(fileURLToPath(import.meta.url));
const AUSGABE = path.join(WURZEL, "ergebnis");
const BILDER = path.join(AUSGABE, "bilder");

/** Texte von Knöpfen, die ein Schritt nie anklicken darf. */
export const KLICK_VERBOTEN =
  /absenden|abschicken|senden|buchen|bestellen|bestellung|zahlungspflichtig|kostenpflichtig|verbindlich|registrieren|anfragen|kaufen|bezahlen|reservieren/i;

/** Supabase-Abrufe, die nach Schreiben klingen. Alle anderen RPC-Aufrufe sind lesend und dürfen durch. */
export const RPC_SCHREIBT =
  /submit|insert|create|anlegen|registr|signup|zaehl|senden|send_|mail|buchen|buchung_|termin_buchen|bestell|anfrage_stellen|reservierung_|storn(o|ier)en|absagen|cancel|update_|delete|loesch|speicher/i;

/** Immer sperren, auch beim Lesen: Zugriffszähler, damit der Prüflauf keine Statistik verfälscht. */
const IMMER_SPERREN = /cloudflareinsights\.com|google-analytics\.com|googletagmanager\.com|plausible\.io|umami|matomo/i;

const LESEN = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Adressen, die nicht im öffentlichen Repo stehen sollen (zum Beispiel eine Vorschau vor dem Start):
 * `"url": "geheim:NAME"` liest die Adresse aus der Umgebungsvariable NAME, in GitHub aus dem Secret gleichen Namens.
 * Fehlt sie, wird die Seite übersprungen, nicht rot. In Bericht, ergebnis.json, Issue und Konsole steht statt der
 * Adresse und ihres Hostnamens „‹geheim›“ (GitHub schwärzt von selbst nur den vollen Wert des Secrets).
 */
export const GEHEIM = /^geheim:([A-Z][A-Z0-9_]*)$/;

export function adresseAufloesen(seite, env = process.env) {
  const m = GEHEIM.exec(seite.url ?? "");
  if (!m) return { ...seite };
  const wert = (env[m[1]] ?? "").trim().replace(/\/$/, "");
  if (!/^https:\/\//.test(wert)) return { ...seite, url: null, fehlt: m[1] };
  return { ...seite, url: wert, geheim: true };
}

export function schwaerzen(text, adressen) {
  let t = String(text);
  for (const a of adressen) t = t.split(a).join("‹geheim›").split(new URL(a).host).join("‹geheim›");
  return t;
}

// ---------------------------------------------------------------------------------------------------------------
// Eingaben

function argumente(argv) {
  const o = { datei: path.join(WURZEL, "seiten.json"), nur: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--datei") o.datei = path.resolve(argv[++i]);
    else if (argv[i] === "--nur") o.nur = String(argv[++i]).toLowerCase();
    else throw new Error(`unbekannter Parameter ${argv[i]}`);
  }
  return o;
}

const SCHRITT_ARTEN = ["klick", "waehle", "fuelle", "zeit", "scrolle"];

/** Prüft die Liste, bevor ein Browser startet. Wirft mit einer verständlichen Meldung. */
export function konfigPruefen(k) {
  const f = [];
  if (!Array.isArray(k.seiten) || k.seiten.length === 0) f.push("„seiten“ fehlt oder ist leer");
  const namen = new Set();
  for (const [i, s] of (k.seiten ?? []).entries()) {
    const wo = `Seite ${i + 1} (${s.name ?? "ohne Namen"})`;
    if (!s.name) f.push(`${wo}: „name“ fehlt`);
    if (namen.has(s.name)) f.push(`${wo}: Name doppelt`);
    namen.add(s.name);
    if (!/^https:\/\//.test(s.url ?? "") && !GEHEIM.test(s.url ?? "")) f.push(`${wo}: „url“ muss mit https:// beginnen (oder geheim:NAME)`);
    if (!s.text) f.push(`${wo}: „text“ fehlt (ein Text, der sicher auf der Startseite steht)`);
    for (const u of s.unterseiten ?? []) {
      if (!u.name || !u.pfad || !u.text) f.push(`${wo}: Unterseite braucht „name“, „pfad“ und „text“`);
    }
    for (const fo of s.formulare ?? []) {
      if (!fo.name || !fo.pfad) f.push(`${wo}: Formular braucht „name“ und „pfad“`);
      if (!Array.isArray(fo.felder) || fo.felder.length === 0) f.push(`${wo}, ${fo.name}: „felder“ fehlt`);
      if (!fo.knopf) f.push(`${wo}, ${fo.name}: „knopf“ fehlt (der Knopf zum Absenden, er wird nur gesucht, nie geklickt)`);
      for (const sch of fo.schritte ?? []) {
        const art = Object.keys(sch).find((a) => SCHRITT_ARTEN.includes(a));
        if (!art) f.push(`${wo}, ${fo.name}: unbekannter Schritt ${JSON.stringify(sch)}`);
        if (art === "klick" && KLICK_VERBOTEN.test(sch.klick)) f.push(`${wo}, ${fo.name}: Schritt „${sch.klick}“ klingt nach Absenden`);
        if (art === "fuelle" && typeof sch.mit !== "string") f.push(`${wo}, ${fo.name}: „fuelle“ braucht „mit“`);
      }
    }
    if (s.probe) {
      const p = s.probe;
      if (!GEHEIM.test(p.url ?? "")) f.push(`${wo}: „probe.url“ muss geheim:NAME sein (die Adresse der Probe steht nie offen im Repo)`);
      if (!/^[A-Z][A-Z0-9_]*$/.test(p.geheimnis ?? "")) f.push(`${wo}: „probe.geheimnis“ braucht den Namen eines Secrets (GROSS_MIT_UNTERSTRICH)`);
    }
    if (s.zustand) {
      const z = s.zustand;
      if (!z.pfad || !/^[A-Z][A-Z0-9_]*$/.test(z.geheimnis ?? "")) f.push(`${wo}: „zustand“ braucht „pfad“ und „geheimnis“ (Name eines Secrets, GROSS_MIT_UNTERSTRICH)`);
    }
  }
  if (f.length) throw new Error("seiten.json ist nicht in Ordnung:\n  - " + f.join("\n  - "));
}

/**
 * Zustand der Aufsicht einer App von innen (zum Beispiel Kartenwirt `/api/zustand`, E-106): `GET` mit
 * `Authorization: Bearer <Secret>`. Erwartet JSON `{ ok, zeitplanVorMinuten, befunde }`, wahlweise `sicherungVorMinuten`. Rot, wenn die Antwort nicht 200
 * ist oder `ok` nicht true (Zeitplan steht länger als 90 Minuten oder es gibt Befunde). So merkt der Wächter auch,
 * wenn die Aufsicht selbst nicht mehr läuft und darum keine Mail mehr schickt. Fehlt das Secret: lokal übersprungen,
 * in GitHub rot (dort soll es gesetzt sein). Das Secret steht nie im Bericht.
 */
export async function zustandPruefen(url, geheimnisName, env = process.env, zeitlimitMs = 30000) {
  const geheimnis = (env[geheimnisName] ?? "").trim();
  if (!geheimnis) {
    return env.GITHUB_ACTIONS
      ? { ok: false, detail: `Secret ${geheimnisName} fehlt im Repo` }
      : { ok: true, uebersprungen: true, detail: `übersprungen, Secret ${geheimnisName} fehlt (nur lokal)` };
  }
  const beginn = Date.now();
  try {
    const antwort = await fetch(url, { headers: { authorization: `Bearer ${geheimnis}` }, signal: AbortSignal.timeout(zeitlimitMs) });
    const ms = Date.now() - beginn;
    if (antwort.status !== 200) return { ok: false, ms, detail: `Antwort ${antwort.status}${antwort.status === 401 ? " (Secret passt nicht)" : antwort.status === 503 ? " (in der App nicht eingerichtet)" : ""}` };
    const d = await antwort.json().catch(() => null);
    if (!d || typeof d.ok !== "boolean") return { ok: false, ms, detail: "Antwort ist kein Zustand (JSON mit „ok“ erwartet)" };
    // `sicherungVorMinuten` (Kartenwirt E-109): Minuten seit der letzten vollständigen Sicherung, null = noch nie.
    const sicherung = !("sicherungVorMinuten" in d) ? "" : d.sicherungVorMinuten == null ? ", noch keine Sicherung" : `, letzte Sicherung vor ${Math.round(d.sicherungVorMinuten / 60)} Stunden`;
    const stand = `Zeitplan vor ${d.zeitplanVorMinuten ?? "?"} Minuten, ${d.befunde ?? 0} Befund(e)${sicherung}`;
    return { ok: d.ok, ms, detail: d.ok ? stand : `${stand}: Aufsicht meldet ein Problem oder läuft nicht` };
  } catch (e) {
    return { ok: false, ms: Date.now() - beginn, detail: `nicht erreichbar: ${kurz(e.message)}` };
  }
}

/**
 * Probebuchung (Wächter Stufe 2): `POST` ohne Inhalt an die Probe-Adresse des Projekts mit dem Kopf
 * `x-probe-schluessel`. Das Projekt bucht im Prüfbetrieb, sagt ab, räumt auf und zählt nach (cutzuu
 * `docs/WAECHTER-PROBE.md`). Grün nur bei 200 **und** `ok: true` **und** `spuren_gesamt: 0`.
 * Fehlen Adresse und Schlüssel beide, ist die Probe noch nicht eingerichtet: übersprungen, nicht rot. Fehlt nur eins,
 * ist sie in GitHub rot (halb eingerichtet), lokal übersprungen. Schlüssel und Adresse stehen nie im Ergebnis.
 */
export async function probePruefen(probe, env = process.env, zeitlimitMs = 60000) {
  const m = GEHEIM.exec(probe.url ?? "");
  const url = m ? (env[m[1]] ?? "").trim() : "";
  const schluessel = (env[probe.geheimnis] ?? "").trim();
  if (!url && !schluessel) return { ok: true, uebersprungen: true, detail: `übersprungen, noch nicht eingerichtet (Secrets ${m?.[1]} und ${probe.geheimnis} fehlen)` };
  if (!url || !schluessel) {
    const fehlt = !url ? m?.[1] : probe.geheimnis;
    return env.GITHUB_ACTIONS
      ? { ok: false, detail: `Secret ${fehlt} fehlt im Repo` }
      : { ok: true, uebersprungen: true, detail: `übersprungen, Secret ${fehlt} fehlt (nur lokal)` };
  }
  const beginn = Date.now();
  try {
    const antwort = await fetch(url, { method: "POST", headers: { "x-probe-schluessel": schluessel }, signal: AbortSignal.timeout(zeitlimitMs) });
    const ms = Date.now() - beginn;
    const d = await antwort.json().catch(() => null);
    const bekannt = { 401: "Schlüssel passt nicht (401)", 503: "in der App nicht eingerichtet (503)", 409: "kein Prüfbetrieb gefunden (409)", 405: "nur POST erlaubt (405)" };
    if (bekannt[antwort.status]) return { ok: false, ms, detail: bekannt[antwort.status] };
    if (!d || typeof d.ok !== "boolean") return { ok: false, ms, detail: `Antwort ${antwort.status}, kein Ergebnis der Probe (JSON mit „ok“ erwartet)` };
    const schritte = Array.isArray(d.schritte) ? d.schritte : [];
    const spuren = Object.entries(d.spuren ?? {}).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`);
    if (antwort.status === 200 && d.ok === true && d.spuren_gesamt === 0) {
      return { ok: true, ms, detail: `${schritte.length} Schritte grün (${schritte.map((s) => s.schritt).join(", ")}), nichts blieb liegen` };
    }
    const rot = schritte.find((s) => s.ok === false);
    const teile = [];
    if (rot) teile.push(`Schritt „${rot.schritt}“ rot${rot.hinweis ? `: ${kurz(String(rot.hinweis), 200)}` : ""}`);
    if (d.spuren_gesamt) teile.push(`liegen geblieben: ${spuren.join(", ") || d.spuren_gesamt}`);
    if (d.fehler) teile.push(`Fehler: ${kurz(String(d.fehler), 120)}`);
    return { ok: false, ms, status: antwort.status, detail: `Antwort ${antwort.status}${teile.length ? ", " + teile.join("; ") : ""}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - beginn, detail: `nicht erreichbar: ${kurz(String(e.message ?? e))}` };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Hilfen

// Leerzeichen im gesuchten Text passen auf jede Art Leerraum, auch auf das geschützte Leerzeichen („§ 5“ steht auf
// naillery.com seit 14.12.2026 mit geschütztem Leerzeichen, die Prüfung war deshalb zu Unrecht rot).
export const nameMuster = (text) =>
  new RegExp(String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "i");
const kurz = (s, n = 160) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/**
 * Beschreibt, welche Daten-Anfragen einer Seite noch offen oder fehlgeschlagen sind, wenn ein Text nicht erscheint.
 * So zeigt der Bericht, ob die App hängt oder ihre Datenquelle nicht antwortet (cutzuu, 16. und 21.12.2026: nur Ladegerüst).
 * Ohne geheime Adressen: Anfragen an die eigene Seite heißen „eigene Seite“, fremde nur mit den letzten zwei Teilen des
 * Hostnamens (supabase.co statt <projekt>.supabase.co), Pfade ohne Abfrage und gekürzt.
 */
export function anfragenBeschreiben({ offen = [], fehler = [] }, seitenHost, jetzt = Date.now()) {
  const wo = (url) => {
    try {
      const u = new URL(url);
      const host = u.host === seitenHost ? "eigene Seite" : u.hostname.split(".").slice(-2).join(".");
      return `${host} ${kurz(u.pathname, 50)}`;
    } catch { return "unbekannte Adresse"; }
  };
  const teile = [];
  if (offen.length) {
    const liste = [...offen].sort((a, b) => a.seit - b.seit).slice(0, 3)
      .map((o) => `${wo(o.url)} seit ${Math.round((jetzt - o.seit) / 1000)} s`);
    teile.push(`${offen.length} Anfrage${offen.length === 1 ? "" : "n"} ohne Antwort (${liste.join("; ")})`);
  }
  if (fehler.length) {
    teile.push(`${fehler.length} fehlgeschlagen (${fehler.slice(0, 3).map((x) => `${wo(x.url)}: ${kurz(x.grund, 40)}`).join("; ")})`);
  }
  return teile.length ? teile.join(", ") : "alle Daten-Anfragen beantwortet";
}
const dateiname = (s) => s.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const sekunden = (ms) => (ms == null ? "" : `${(ms / 1000).toFixed(1).replace(".", ",")} s`);

/** Tage, bis das Zertifikat der Adresse abläuft. */
export function zertifikatTage(host, port = 443) {
  return new Promise((ok, fehler) => {
    const sock = tls.connect({ host, port, servername: host, timeout: 15000 }, () => {
      const cert = sock.getPeerCertificate();
      const autorisiert = sock.authorized;
      const grund = sock.authorizationError;
      sock.end();
      if (!cert?.valid_to) return fehler(new Error("kein Zertifikat erhalten"));
      ok({ tage: Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86_400_000), bis: new Date(cert.valid_to), autorisiert, grund });
    });
    sock.on("timeout", () => { sock.destroy(); fehler(new Error("keine Antwort in 15 s")); });
    sock.on("error", fehler);
  });
}

/** Lässt nur lesende Anfragen hinaus, siehe Kopf der Datei. Merkt sich, was gesperrt wurde. */
export async function schutz(ctx, gesperrt, extraSperren = [], erlauben = []) {
  await ctx.route("**/*", (route) => {
    const r = route.request();
    const url = r.url();
    const sperren = () => { gesperrt.push(`${r.method()} ${url.split("?")[0]}`); return route.abort("blockedbyclient"); };
    if (IMMER_SPERREN.test(url)) return sperren();
    if (extraSperren.some((m) => m.test(url))) return sperren();
    if (LESEN.has(r.method())) return route.continue();
    if (erlauben.some((m) => m.test(url))) return route.continue();
    const rpc = /\/rest\/v1\/rpc\/([\w-]+)/.exec(url);
    if (rpc && !RPC_SCHREIBT.test(rpc[1])) return route.continue();
    return sperren();
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Schritte eines Formulars oder einer Buchung bis vor das Absenden

async function klickbar(page, text) {
  const n = nameMuster(text);
  return page.getByRole("button", { name: n })
    .or(page.getByRole("link", { name: n }))
    .or(page.getByRole("tab", { name: n }))
    .first();
}

async function schrittAusfuehren(page, sch, knopf) {
  if ("scrolle" in sch) {
    const z = page.locator(sch.scrolle).first();
    await z.waitFor({ state: "attached", timeout: 15000 });
    await z.scrollIntoViewIfNeeded();
    await page.waitForTimeout(1200);
    return;
  }
  if ("klick" in sch) {
    const el = await klickbar(page, sch.klick);
    await el.waitFor({ state: "visible", timeout: 15000 });
    const aufschrift = ((await el.innerText().catch(() => "")) || (await el.getAttribute("aria-label")) || "").trim();
    if (KLICK_VERBOTEN.test(aufschrift) || nameMuster(knopf).test(aufschrift)) {
      throw new Error(`Schritt „${sch.klick}“ träfe den Knopf „${kurz(aufschrift, 60)}“, der absenden könnte. Nicht geklickt.`);
    }
    await el.scrollIntoViewIfNeeded();
    await el.click();
    await page.waitForTimeout(1200);
    return;
  }
  if ("waehle" in sch) {
    const el = page.getByRole("radio", { name: nameMuster(sch.waehle) }).or(page.getByRole("checkbox", { name: nameMuster(sch.waehle) })).first();
    await el.waitFor({ state: "attached", timeout: 15000 });
    await el.check({ force: true });
    await page.waitForTimeout(500);
    return;
  }
  if ("fuelle" in sch) {
    const el = page.getByRole("textbox", { name: nameMuster(sch.fuelle) }).or(page.getByLabel(nameMuster(sch.fuelle))).first();
    await el.waitFor({ state: "visible", timeout: 15000 });
    await el.fill(sch.mit);
    return;
  }
  if ("zeit" in sch) {
    // Erste freie Uhrzeit wählen. Ist in dieser Woche nichts frei, bis zu vier Wochen weiterblättern.
    const uhrzeit = page.getByRole("button", { name: /^\s*\d{1,2}[:.]\d{2}/ }).first();
    for (let woche = 0; woche < 5; woche++) {
      if (await uhrzeit.isVisible({ timeout: 4000 }).catch(() => false)) {
        await uhrzeit.click();
        await page.waitForTimeout(800);
        return;
      }
      const weiter = page.getByRole("button", { name: /nächste woche|weiter.*woche|next week/i }).first();
      if (!(await weiter.isEnabled().catch(() => false))) break;
      await weiter.click();
      await page.waitForTimeout(2000);
    }
    throw new Error("in den nächsten fünf Wochen keine freie Uhrzeit gefunden");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Ein Besuch: Seite öffnen, Text suchen, Schritte gehen, Felder und Knopf suchen, Konsole lesen

const ANSICHTEN = {
  rechner: { viewport: { width: 1280, height: 800 } },
  handy: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
};

export async function besuchEinmal(browser, auftrag, einst) {
  const ctx = await browser.newContext({ ...ANSICHTEN[auftrag.ansicht], locale: "de-DE", timezoneId: "Europe/Berlin" });
  const gesperrt = [];
  await schutz(ctx, gesperrt, (auftrag.sperren ?? []).map((m) => new RegExp(m, "i")), (auftrag.erlauben ?? []).map((m) => new RegExp(m, "i")));
  const page = await ctx.newPage();
  page.setDefaultTimeout(einst.zeitlimitMs);
  const konsole = [];
  page.on("console", (m) => { if (m.type() === "error") konsole.push({ text: m.text(), url: m.location()?.url ?? "" }); });
  page.on("pageerror", (e) => konsole.push({ text: `Skriptfehler: ${e.message}`, url: "" }));
  // Daten-Anfragen (fetch/XHR) mitschreiben, damit ein fehlender Text erklärt werden kann
  const offen = new Map();
  const fehlgeschlagen = [];
  const daten = (r) => ["fetch", "xhr"].includes(r.resourceType());
  page.on("request", (r) => { if (daten(r)) offen.set(r, { url: r.url(), seit: Date.now() }); });
  page.on("requestfinished", async (r) => {
    if (!daten(r)) return;
    offen.delete(r);
    const st = (await r.response().catch(() => null))?.status() ?? 0;
    if (st >= 500) fehlgeschlagen.push({ url: r.url(), grund: `Antwort ${st}` });
  });
  page.on("requestfailed", (r) => {
    if (!daten(r)) return;
    offen.delete(r);
    const grund = r.failure()?.errorText ?? "abgebrochen";
    if (!/BLOCKED_BY_CLIENT/i.test(grund)) fehlgeschlagen.push({ url: r.url(), grund });
  });
  const anfragen = () => anfragenBeschreiben({ offen: [...offen.values()], fehler: fehlgeschlagen }, new URL(auftrag.url).host);

  const ergebnis = { ok: false, ms: null, status: null, detail: "", gesperrt };
  try {
    const t0 = Date.now();
    const antwort = await page.goto(auftrag.url, { waitUntil: "load", timeout: einst.zeitlimitMs });
    ergebnis.ms = Date.now() - t0;
    ergebnis.status = antwort?.status() ?? null;
    if (ergebnis.status !== 200) throw new Error(`Antwort ${ergebnis.status ?? "keine"} statt 200`);
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

    const texte = [].concat(auftrag.text ?? []);
    if (texte.length) {
      let suche = page.getByText(nameMuster(texte[0]));
      for (const t of texte.slice(1)) suche = suche.or(page.getByText(nameMuster(t)));
      await suche.filter({ visible: true }).first().waitFor({ state: "visible", timeout: 15000 })
        .catch(() => { throw new Error(`Text „${texte.join("“ oder „")}“ nicht sichtbar – ${anfragen()}`); });
    }

    for (const [i, sch] of (auftrag.schritte ?? []).entries()) {
      await schrittAusfuehren(page, sch, auftrag.knopf ?? "\u0000")
        .catch((e) => { throw new Error(`Schritt ${i + 1} (${JSON.stringify(sch)}): ${kurz(e.message.split("\n")[0])}`); });
    }

    const fehlend = [];
    for (const feld of auftrag.felder ?? []) {
      const el = page.getByRole("textbox", { name: nameMuster(feld) })
        .or(page.getByRole("combobox", { name: nameMuster(feld) }))
        .or(page.getByLabel(nameMuster(feld)))
        .first();
      if (!(await el.isVisible({ timeout: 5000 }).catch(() => false))) {
        await el.waitFor({ state: "visible", timeout: 5000 }).catch(() => fehlend.push(feld));
      }
    }
    if (fehlend.length) throw new Error(`Feld fehlt: ${fehlend.join(", ")}`);
    if (auftrag.knopf) {
      const k = page.getByRole("button", { name: nameMuster(auftrag.knopf) }).first();
      await k.waitFor({ state: "visible", timeout: 8000 }).catch(() => { throw new Error(`Knopf „${auftrag.knopf}“ fehlt`); });
    }

    if (auftrag.ansicht === "handy" && auftrag.seitlich) {
      const breite = await page.evaluate(() => ({ inhalt: document.documentElement.scrollWidth, fenster: window.innerWidth }));
      if (breite.inhalt > breite.fenster + 1) throw new Error(`Am Handy seitlich verschiebbar: Inhalt ${breite.inhalt} px breit bei ${breite.fenster} px`);
    }

    await page.waitForTimeout(800);
    const ignorieren = (auftrag.konsoleIgnorieren ?? []).map((m) => new RegExp(m, "i"));
    const gesperrteAdressen = gesperrt.map((g) => g.split(" ")[1]);
    const echte = konsole.filter((k) =>
      !ignorieren.some((m) => m.test(k.text)) &&
      !gesperrteAdressen.some((a) => (k.url && k.url.startsWith(a)) || k.text.includes(a)) &&
      !(gesperrt.length && /ERR_BLOCKED_BY_CLIENT|blockedbyclient/i.test(k.text)));
    if (echte.length) {
      throw new Error(`Fehler in der Konsole (${echte.length}): ${echte.slice(0, 3).map((k) => kurz(k.text.replace(/\s+/g, " "), 200)).join(" | ")}`);
    }
    ergebnis.ok = true;
  } catch (e) {
    ergebnis.detail = kurz(String(e.message ?? e).split("\n")[0], 300);
    ergebnis.bild = await page.screenshot({ fullPage: false }).catch(() => null);
  } finally {
    await ctx.close();
  }
  return ergebnis;
}

// Bis zu „versuche“ Besuche. Die Pausen wachsen (Standard 5 s, dann 45 s): Am 16. und 21.12.2026 kam die Datenquelle der
// cutzuu-Vorschau rund eine Minute lang nicht, zwei Versuche im Abstand von 5 s waren beide rot, am Tag darauf alles grün.
async function besuch(browser, auftrag, einst) {
  let r = await besuchEinmal(browser, auftrag, einst);
  const erster = r.detail;
  for (let n = 2; !r.ok && n <= einst.versuche; n++) {
    await new Promise((w) => setTimeout(w, einst.pausenMs[n - 2] ?? einst.pausenMs.at(-1) ?? 5000));
    r = await besuchEinmal(browser, auftrag, einst);
    if (r.ok) r.warnung = `erst im ${n}. Versuch grün (vorher: ${kurz(erster, 160)})`;
  }
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// Eine Seite mit allen Prüfungen

async function seitePruefen(browser, seite, einst) {
  const zeilen = [];
  const basis = new URL(seite.url);
  const adresse = (pfad) => new URL(pfad, basis).toString();
  const gemeinsam = { konsoleIgnorieren: seite.konsoleIgnorieren, sperren: seite.sperren, erlauben: seite.erlauben };

  // Zertifikat
  try {
    const z = await zertifikatTage(basis.hostname);
    const ok = z.autorisiert && z.tage >= einst.zertifikatMindestTage;
    zeilen.push({
      pruefung: "SSL-Zertifikat", ok,
      detail: z.autorisiert
        ? `noch ${z.tage} Tage gültig (bis ${z.bis.toLocaleDateString("de-DE")})${ok ? "" : `, weniger als ${einst.zertifikatMindestTage}`}`
        : `nicht vertrauenswürdig: ${z.grund}`,
    });
  } catch (e) {
    zeilen.push({ pruefung: "SSL-Zertifikat", ok: false, detail: `nicht abrufbar: ${e.message}` });
  }

  const auftraege = [
    { pruefung: "Startseite am Rechner", url: seite.url, ansicht: "rechner", text: seite.text },
    { pruefung: "Startseite am Handy (390 px)", url: seite.url, ansicht: "handy", text: seite.text, seitlich: true },
    ...(seite.unterseiten ?? []).map((u) => ({
      pruefung: u.name, url: adresse(u.pfad), ansicht: "handy", text: u.text,
      konsoleIgnorieren: [...(seite.konsoleIgnorieren ?? []), ...(u.konsoleIgnorieren ?? [])],
      erlauben: [...(seite.erlauben ?? []), ...(u.erlauben ?? [])],
    })),
    ...(seite.formulare ?? []).map((f) => ({
      pruefung: `${f.name} bis vor das Absenden`, url: adresse(f.pfad), ansicht: "handy", text: f.text,
      schritte: f.schritte, felder: f.felder, knopf: f.knopf,
      konsoleIgnorieren: [...(seite.konsoleIgnorieren ?? []), ...(f.konsoleIgnorieren ?? [])],
    })),
  ];
  for (const a of auftraege) {
    const r = await besuch(browser, { ...gemeinsam, ...a }, einst);
    const zeile = { pruefung: a.pruefung, ok: r.ok, ms: r.ms, url: a.url, detail: r.detail, warnung: r.warnung, gesperrt: r.gesperrt };
    if (!r.ok && r.bild) {
      fs.mkdirSync(BILDER, { recursive: true });
      zeile.bild = `${dateiname(seite.name)}--${dateiname(a.pruefung)}.png`;
      fs.writeFileSync(path.join(BILDER, zeile.bild), r.bild);
    }
    if (r.ok && r.ms > einst.ladezeitWarnungMs) zeile.warnung = [zeile.warnung, `langsam: ${sekunden(r.ms)}`].filter(Boolean).join("; ");
    zeilen.push(zeile);
    console.log(`${r.ok ? "✔" : "✘"} ${seite.name} · ${a.pruefung}${r.ms != null ? ` · ${sekunden(r.ms)}` : ""}${r.ok ? "" : ` · ${r.detail}`}${zeile.warnung ? ` · Hinweis: ${zeile.warnung}` : ""}`);
  }
  if (seite.zustand) {
    const url = adresse(seite.zustand.pfad);
    let r = await zustandPruefen(url, seite.zustand.geheimnis, process.env, einst.zeitlimitMs);
    if (!r.ok) {
      await new Promise((w) => setTimeout(w, 5000));
      r = await zustandPruefen(url, seite.zustand.geheimnis, process.env, einst.zeitlimitMs);
    }
    zeilen.push({ pruefung: "Aufsicht der App (Zustand)", ok: r.ok, ms: r.ms, url, detail: r.detail, warnung: r.uebersprungen ? r.detail : undefined });
    console.log(`${r.ok ? "✔" : "✘"} ${seite.name} · Aufsicht der App (Zustand) · ${r.detail}`);
  }
  if (seite.probe) {
    let r = await probePruefen(seite.probe, process.env);
    // Ein zweiter Versuch nur, wenn die Probe nicht antwortete oder ein Schritt rot war; sie räumt vorher selbst auf.
    if (!r.ok && (r.status === 500 || r.detail.startsWith("nicht erreichbar"))) {
      await new Promise((w) => setTimeout(w, 5000));
      r = await probePruefen(seite.probe, process.env);
    }
    zeilen.push({ pruefung: "Probebuchung im Prüfbetrieb", ok: r.ok, ms: r.ms, detail: r.detail, warnung: r.uebersprungen ? r.detail : undefined, probe: !r.uebersprungen });
    console.log(`${r.ok ? "✔" : "✘"} ${seite.name} · Probebuchung · ${r.detail}`);
  }
  return { name: seite.name, url: seite.url, zeilen };
}

// ---------------------------------------------------------------------------------------------------------------
// Bericht

export function berichtSchreiben(ergebnisse, beginn, dauerMs) {
  const alle = ergebnisse.flatMap((s) => s.zeilen.map((z) => ({ ...z, seite: s.name })));
  const rot = alle.filter((z) => !z.ok);
  const zeit = beginn.toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });
  const z = [];
  z.push(`# Wächter, Lauf vom ${zeit} Uhr`, "");
  z.push(rot.length
    ? `**${rot.length} von ${alle.length} Prüfungen rot.** Betroffen: ${[...new Set(rot.map((r) => r.seite))].join(", ")}.`
    : `**Alles grün.** ${alle.length} Prüfungen auf ${ergebnisse.length} Seiten, Dauer ${sekunden(dauerMs)}.`, "");
  if (rot.length) {
    z.push("## Was nicht geht", "");
    for (const r of rot) z.push(`- **${r.seite} · ${r.pruefung}:** ${r.detail}${r.url ? ` (${r.url})` : ""}${r.bild ? ` Bild: \`${r.bild}\`` : ""}`);
    z.push("", "Die Bildschirmfotos hängen als Artefakt „bilder“ an diesem Lauf.", "");
  }
  for (const s of ergebnisse) {
    z.push(`## ${s.name}`, "", s.url, "", "| Prüfung | Ergebnis | Ladezeit | Hinweis |", "|---|---|---|---|");
    for (const r of s.zeilen) {
      const hinweis = r.ok ? (r.warnung ?? (r.pruefung === "SSL-Zertifikat" ? r.detail : "")) : r.detail;
      z.push(`| ${r.pruefung} | ${r.ok ? "grün" : "**rot**"} | ${sekunden(r.ms)} | ${String(hinweis ?? "").replace(/\|/g, "/")} |`);
    }
    const gesperrt = [...new Set(s.zeilen.flatMap((r) => r.gesperrt ?? []))];
    if (gesperrt.length) z.push("", `Nicht hinausgelassen (Schutz vor Absenden und Zählern): ${gesperrt.map((g) => `\`${g}\``).join(", ")}`);
    z.push("");
  }
  const proben = ergebnisse.filter((s) => s.zeilen.some((r) => r.probe)).map((s) => s.name);
  z.push(proben.length
    ? `Von außen geprüft, nichts abgeschickt. Ausnahme: die Probebuchung im Prüfbetrieb (${proben.join(", ")}), die das Projekt selbst wieder löscht.`
    : "Nur von außen geprüft: Nichts wurde abgeschickt, gebucht oder bestellt.");
  return z.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------

async function main() {
  const o = argumente(process.argv);
  const konfig = JSON.parse(fs.readFileSync(o.datei, "utf8"));
  konfigPruefen(konfig);
  const einst = { zertifikatMindestTage: 14, ladezeitWarnungMs: 5000, zeitlimitMs: 30000, versuche: 3, pausenMs: [5000, 45000], ...konfig.einstellungen };
  const gewaehlt = konfig.seiten.filter((s) => !o.nur || s.name.toLowerCase().includes(o.nur)).map((s) => adresseAufloesen(s));
  if (!gewaehlt.length) throw new Error(`keine Seite passt zu „${o.nur}“`);
  const uebersprungen = gewaehlt.filter((s) => s.fehlt);
  const seiten = gewaehlt.filter((s) => !s.fehlt);
  const geheim = [
    ...seiten.filter((s) => s.geheim).map((s) => s.url),
    ...seiten.map((s) => s.probe && adresseAufloesen({ url: s.probe.url }).url).filter(Boolean),
  ];
  if (geheim.length) {
    const log = console.log;
    console.log = (...a) => log(...a.map((x) => (typeof x === "string" ? schwaerzen(x, geheim) : x)));
  }
  for (const s of uebersprungen) console.log(`– ${s.name} übersprungen: Secret ${s.fehlt} fehlt`);

  fs.rmSync(AUSGABE, { recursive: true, force: true });
  fs.mkdirSync(AUSGABE, { recursive: true });
  const beginn = new Date();
  const browser = await chromium.launch();
  let ergebnisse;
  try {
    ergebnisse = await Promise.all(seiten.map((s) => seitePruefen(browser, s, einst)));
  } finally {
    await browser.close();
  }
  let bericht = berichtSchreiben(ergebnisse, beginn, Date.now() - beginn.getTime());
  if (uebersprungen.length) bericht += "\n\n" + uebersprungen.map((s) => `Übersprungen: ${s.name} (Secret ${s.fehlt} fehlt).`).join("\n");
  bericht = schwaerzen(bericht, geheim);
  fs.writeFileSync(path.join(AUSGABE, "bericht.md"), bericht + "\n");
  fs.writeFileSync(path.join(AUSGABE, "ergebnis.json"), schwaerzen(JSON.stringify({ beginn, ergebnisse }, null, 2), geheim) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, bericht + "\n");
  const rot = ergebnisse.flatMap((s) => s.zeilen).filter((z) => !z.ok).length;
  console.log(`\n${rot ? `✘ ${rot} Prüfungen rot` : "✔ alles grün"}. Bericht: ergebnis/bericht.md`);
  process.exitCode = rot ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`Wächter abgebrochen: ${e.message}`);
    process.exitCode = 2;
  });
}
