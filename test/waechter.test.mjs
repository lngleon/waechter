// Prüft die Sicherungen des Wächters: Er darf nie etwas abschicken. `npm test`
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "playwright";
import { KLICK_VERBOTEN, RPC_SCHREIBT, konfigPruefen, schutz } from "../pruefen.mjs";

test("seiten.json ist gültig", () => {
  konfigPruefen(JSON.parse(fs.readFileSync(new URL("../seiten.json", import.meta.url), "utf8")));
});

test("ein Schritt, der absenden würde, wird abgelehnt", () => {
  const seite = (klick) => ({ seiten: [{ name: "x", url: "https://x.de", text: "x", formulare: [{ name: "f", pfad: "/", felder: ["a"], knopf: "Senden", schritte: [{ klick }] }] }] });
  for (const k of ["Zahlungspflichtig buchen", "Anfrage senden", "Projekt anfragen", "Registrieren", "Jetzt bestellen", "Tisch reservieren"]) {
    assert.throws(() => konfigPruefen(seite(k)), /klingt nach Absenden/, k);
  }
  for (const k of ["Weiter", "Herren", "Termin auswählen", "Zum normalen Formular"]) {
    assert.doesNotThrow(() => konfigPruefen(seite(k)), k);
    assert.equal(KLICK_VERBOTEN.test(k), false, k);
  }
});

test("lesende Datenbank-Abrufe gehen durch, schreibende nicht", () => {
  const lesen = ["get_stornoregeln_vorschau", "online_buchbar_daten", "person_belegung", "widerrufsfrist_ende",
    "studio_ist_gesperrt", "studio_luecken_aktiv", "get_public_studio_artists", "get_artist_schedule_blocks"];
  const schreiben = ["submit_contact_request", "besuch_zaehlen", "bestellung_aufgeben", "reservierung_anfragen",
    "feier_anfrage_stellen", "anfrage_stellen", "gast_termin_buchen", "gast_termin_absagen", "create_booking"];
  for (const n of lesen) assert.equal(RPC_SCHREIBT.test(n), false, n);
  for (const n of schreiben) assert.equal(RPC_SCHREIBT.test(n), true, n);
});

test("der Browser lässt keine schreibende Anfrage hinaus", async () => {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext();
    const gesperrt = [];
    await schutz(ctx, gesperrt);
    const page = await ctx.newPage();
    await page.goto("https://leonlangdigital.de/impressum");
    const antwort = await page.evaluate(async () => {
      const versuch = async (url, init) => fetch(url, init).then((r) => `durch ${r.status}`, () => "abgebrochen");
      return {
        anfrage: await versuch("/api/anfrage", { method: "POST", body: "{}" }),
        rpc: await versuch("https://beispiel.supabase.co/rest/v1/rpc/submit_contact_request", { method: "POST", body: "{}" }),
        funktion: await versuch("https://beispiel.supabase.co/functions/v1/gast-termin-buchen", { method: "POST", body: "{}" }),
      };
    });
    assert.deepEqual(antwort, { anfrage: "abgebrochen", rpc: "abgebrochen", funktion: "abgebrochen" });
    // Die drei Versuche müssen unter den gesperrten sein. Nicht die genaue Zahl prüfen: Aus dem Rechenzentrum von
    // GitHub sperrt der Schutz zusätzlich, was die Seite selbst schickt (erster Lauf 11.12.2026: 4 statt 3).
    for (const u of ["/api/anfrage", "/rest/v1/rpc/submit_contact_request", "/functions/v1/gast-termin-buchen"]) {
      assert.ok(gesperrt.some((g) => g.startsWith("POST ") && g.endsWith(u)), `${u} nicht gesperrt: ${gesperrt.join(", ")}`);
    }
    console.log("gesperrt:", gesperrt.join(", "));
  } finally {
    await browser.close();
  }
});

test("geheime Adressen kommen aus der Umgebung und stehen nirgends im Bericht", async () => {
  const { adresseAufloesen, schwaerzen } = await import("../pruefen.mjs");
  const seite = { name: "Vorschau", url: "geheim:BEISPIEL_VORSCHAU", text: "x" };
  assert.deepEqual(adresseAufloesen(seite, {}), { ...seite, url: null, fehlt: "BEISPIEL_VORSCHAU" });
  const da = adresseAufloesen(seite, { BEISPIEL_VORSCHAU: "https://geheim-beispiel.example/" });
  assert.equal(da.url, "https://geheim-beispiel.example");
  assert.equal(da.geheim, true);
  const text = "rot (https://geheim-beispiel.example/impressum), Konsole: geheim-beispiel.example/x.js";
  const ohne = schwaerzen(text, [da.url]);
  assert.equal(ohne.includes("geheim-beispiel.example"), false, ohne);
  assert.doesNotThrow(() => konfigPruefen({ seiten: [seite] }));
});

test("seiten.json nennt keine Vorschau-Adresse offen", () => {
  const text = fs.readFileSync(new URL("../seiten.json", import.meta.url), "utf8");
  assert.equal(/vorschau\.vercel\.app|workers\.dev/i.test(text), false, "Vorschau-Adressen gehören in ein Secret (geheim:NAME)");
});
