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

test("gesuchter Text passt auch bei geschütztem Leerzeichen", async () => {
  const { nameMuster } = await import("../pruefen.mjs");
  assert.equal(nameMuster("Angaben gemäß § 5 DDG").test("Angaben gemäß § 5 DDG"), true);
  assert.equal(nameMuster("Angaben gemäß § 5 DDG").test("Angaben gemäß § 5 DDG"), true);
  assert.equal(nameMuster("Angaben gemäß § 5 DDG").test("Angaben gemäß § 6 DDG"), false);
  assert.equal(nameMuster("Preis (ab)").test("preis (ab)"), true);
});

test("seiten.json nennt keine Vorschau-Adresse offen", () => {
  const text = fs.readFileSync(new URL("../seiten.json", import.meta.url), "utf8");
  assert.equal(/vorschau\.vercel\.app|workers\.dev/i.test(text), false, "Vorschau-Adressen gehören in ein Secret (geheim:NAME)");
});

test("Zustand der Aufsicht: grün, rot, falsches Secret, fehlendes Secret", async () => {
  const http = await import("node:http");
  const { zustandPruefen } = await import("../pruefen.mjs");
  let antwort = { ok: true, zeitplanVorMinuten: 12, befunde: 0 };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer beispiel-geheimnis-mit-24-zeichen") { res.writeHead(401); return res.end("Nicht erlaubt."); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(antwort));
  });
  await new Promise((f) => server.listen(0, f));
  const url = `http://127.0.0.1:${server.address().port}/api/zustand`;
  const env = { BEISPIEL_ZUSTAND: "beispiel-geheimnis-mit-24-zeichen" };
  try {
    const gruen = await zustandPruefen(url, "BEISPIEL_ZUSTAND", env);
    assert.equal(gruen.ok, true, gruen.detail);
    assert.match(gruen.detail, /vor 12 Minuten, 0 Befund/);
    antwort = { ok: false, zeitplanVorMinuten: 240, befunde: 0 };
    const steht = await zustandPruefen(url, "BEISPIEL_ZUSTAND", env);
    assert.equal(steht.ok, false);
    assert.match(steht.detail, /vor 240 Minuten/);
    const falsch = await zustandPruefen(url, "BEISPIEL_ZUSTAND", { BEISPIEL_ZUSTAND: "falsch" });
    assert.equal(falsch.ok, false);
    assert.match(falsch.detail, /401/);
    antwort = { ok: false, zeitplanVorMinuten: 5, befunde: 0, sicherungVorMinuten: 1800 };
    const alt = await zustandPruefen(url, "BEISPIEL_ZUSTAND", env);
    assert.equal(alt.ok, false);
    assert.match(alt.detail, /letzte Sicherung vor 30 Stunden/);
    antwort = { ok: false, zeitplanVorMinuten: 5, befunde: 0, sicherungVorMinuten: null };
    assert.match((await zustandPruefen(url, "BEISPIEL_ZUSTAND", env)).detail, /noch keine Sicherung/);
    assert.equal((await zustandPruefen(url, "BEISPIEL_ZUSTAND", {})).uebersprungen, true);
    assert.equal((await zustandPruefen(url, "BEISPIEL_ZUSTAND", { GITHUB_ACTIONS: "true" })).ok, false);
    assert.equal(JSON.stringify([gruen, steht, falsch]).includes("beispiel-geheimnis"), false, "Secret darf nicht im Ergebnis stehen");
  } finally {
    server.close();
  }
});

test("Probebuchung: grün, roter Schritt, Spuren, falscher Schlüssel, nicht eingerichtet", async () => {
  const http = await import("node:http");
  const { probePruefen } = await import("../pruefen.mjs");
  let status = 200;
  let antwort = { ok: true, schritte: [{ schritt: "buchen", ok: true }, { schritt: "absagen", ok: true }], spuren: { buchungen: 0 }, spuren_gesamt: 0 };
  const methoden = [];
  const server = http.createServer((req, res) => {
    methoden.push(req.method);
    if (req.headers["x-probe-schluessel"] !== "beispiel-probe-schluessel-mit-32-zeichen") { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"ok":false,"fehler":"schluessel"}'); }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(antwort));
  });
  await new Promise((f) => server.listen(0, f));
  const probe = { url: "geheim:BEISPIEL_PROBE_URL", geheimnis: "BEISPIEL_PROBE_SCHLUESSEL" };
  const env = { BEISPIEL_PROBE_URL: `http://127.0.0.1:${server.address().port}/functions/v1/probe`, BEISPIEL_PROBE_SCHLUESSEL: "beispiel-probe-schluessel-mit-32-zeichen" };
  try {
    const gruen = await probePruefen(probe, env);
    assert.equal(gruen.ok, true, gruen.detail);
    assert.equal(methoden[0], "POST");
    status = 500;
    antwort = { ok: false, schritte: [{ schritt: "buchen", ok: true }, { schritt: "absagen", ok: false, hinweis: "Link abgelaufen" }], spuren: { buchungen: 1 }, spuren_gesamt: 1 };
    const rot = await probePruefen(probe, env);
    assert.equal(rot.ok, false);
    assert.match(rot.detail, /„absagen“ rot: Link abgelaufen/);
    assert.match(rot.detail, /buchungen 1/);
    status = 200;
    antwort = { ok: true, schritte: [], spuren: { mails: 2 }, spuren_gesamt: 2 };
    assert.equal((await probePruefen(probe, env)).ok, false, "Spuren machen rot, auch bei ok:true");
    const falsch = await probePruefen(probe, { ...env, BEISPIEL_PROBE_SCHLUESSEL: "falsch" });
    assert.match(falsch.detail, /401/);
    const leer = await probePruefen(probe, { GITHUB_ACTIONS: "true" });
    assert.equal(leer.ok, true);
    assert.equal(leer.uebersprungen, true);
    assert.equal((await probePruefen(probe, { GITHUB_ACTIONS: "true", BEISPIEL_PROBE_URL: env.BEISPIEL_PROBE_URL })).ok, false, "halb eingerichtet ist in GitHub rot");
    const alles = JSON.stringify([gruen, rot, falsch]);
    assert.equal(alles.includes("beispiel-probe-schluessel") || alles.includes("127.0.0.1"), false, "Schlüssel und Adresse dürfen nicht im Ergebnis stehen");
  } finally {
    server.close();
  }
});

test("Probe-Adresse muss geheim sein", () => {
  const seite = (url) => ({ seiten: [{ name: "x", url: "https://x.de", text: "x", probe: { url, geheimnis: "X_SCHLUESSEL" } }] });
  assert.throws(() => konfigPruefen(seite("https://abc.supabase.co/functions/v1/probe")), /geheim:NAME/);
  assert.doesNotThrow(() => konfigPruefen(seite("geheim:X_PROBE_URL")));
});

test("fehlender Text nennt offene und fehlgeschlagene Daten-Anfragen, ohne geheime Adresse", async () => {
  const { anfragenBeschreiben } = await import("../pruefen.mjs");
  const jetzt = 100000;
  const t = anfragenBeschreiben({
    offen: [{ url: "https://abcxyz.supabase.co/rest/v1/salons?select=*&slug=eq.x", seit: jetzt - 23000 }],
    fehler: [{ url: "https://geheim-vorschau.example/api/zeiten?tag=1", grund: "net::ERR_TIMED_OUT" }],
  }, "geheim-vorschau.example", jetzt);
  assert.match(t, /1 Anfrage ohne Antwort \(supabase\.co \/rest\/v1\/salons seit 23 s\)/);
  assert.match(t, /1 fehlgeschlagen \(eigene Seite \/api\/zeiten: net::ERR_TIMED_OUT\)/);
  assert.equal(/abcxyz|geheim-vorschau|select=/.test(t), false, t);
  assert.equal(anfragenBeschreiben({}, "x.de"), "alle Daten-Anfragen beantwortet");
});

test("Seite, deren Daten nicht kommen: rot mit Grund im Bericht", async () => {
  const http = await import("node:http");
  const { besuchEinmal } = await import("../pruefen.mjs");
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/daten")) return; // antwortet nie
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><p>Lädt …</p><script>fetch("/daten?geheim=1").then(() => document.body.innerHTML = "<h1>Was möchtest du?</h1>")</script>`);
  });
  await new Promise((w) => server.listen(0, "127.0.0.1", w));
  const browser = await chromium.launch();
  try {
    const url = `http://127.0.0.1:${server.address().port}/book/x`;
    const r = await besuchEinmal(browser, { url, ansicht: "handy", text: "Was möchtest du?" }, { zeitlimitMs: 30000 });
    assert.equal(r.ok, false);
    assert.match(r.detail, /nicht sichtbar – 1 Anfrage ohne Antwort \(eigene Seite \/daten seit \d+ s\)/);
    assert.equal(r.detail.includes("geheim=1"), false);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
