# Wächter

Prüft jeden Morgen alle Seiten von Leon und seinen Kunden von außen, so wie ein Besucher sie sieht. Ist etwas
kaputt, wird der Lauf rot und Leon bekommt Bescheid. Entschieden von Leon am 11.12.2026 („1. a“): ein eigenes kleines
Programm, kostenlos über GitHub.

**Nur lesend.** Kein Formular wird abgeschickt, nichts gebucht oder bestellt. Zwei Sicherungen erzwingen das:
Schritte dürfen keinen Knopf klicken, der nach Absenden klingt, und der Browser lässt keine schreibende Anfrage
hinaus (Einzelheiten im Kopf von `pruefen.mjs`, Tests in `test/`). Zugriffszähler werden ebenfalls gesperrt, damit
die Statistik der Kunden nicht wächst.

## Was geprüft wird

Für jede Seite in `seiten.json`:

- SSL-Zertifikat noch mindestens 14 Tage gültig
- Startseite am Rechner und am Handy (390 px breit): Antwort 200, Ladezeit, ein fester Text ist sichtbar, am Handy
  nicht seitlich verschiebbar
- Unterseiten wie Kontakt, Impressum, Datenschutz und der Einstieg in die Buchung: Antwort 200, Text sichtbar
- Formular oder Buchung bis vor das Absenden: Schritte durchklicken, dann müssen die Felder und der Knopf zum Absenden
  da sein (der Knopf wird nie geklickt)
- auf jeder besuchten Seite: keine Fehler in der Konsole

Schlägt eine Prüfung fehl, versucht der Wächter sie nach 5 Sekunden noch einmal. Erst wenn sie zweimal rot ist, wird
der Lauf rot. Ladezeiten über 5 Sekunden stehen als Hinweis im Bericht.

Heute geprüft: leonlangdigital.de, www.blumen-lang.de (dazu die Anmeldung im Shop des fremden Anbieters), naillery.com
(hinter dem Zugangscode: Rechtstexte, Buchungs-Einstieg des Prüfstudios, Konto anlegen) und die cutzuu-Vorschau
(Muster-Salon `salon-am-bogen` bis zur Zusammenfassung der Buchung; die Adresse steht als Secret, siehe unten).

## Wann

Täglich um 05:10 UTC, also 06:10 Uhr im Winter und 07:10 Uhr im Sommer. GitHub startet geplante Läufe oft ein paar
Minuten später. Von Hand: Actions → Wächter → „Run workflow“, oder `gh workflow run waechter.yml -R lngleon/waechter`.

## Wo die Fehler-Meldung ankommt

1. **Mail von GitHub.** Bei geplanten Läufen geht die Mitteilung an den, der den Workflow angelegt hat, oder an den,
   der den Zeitplan (`cron`) zuletzt geändert hat. Das ist `lngleon`. So steht es in der Hilfe von GitHub
   („Notifications for workflow runs“, gelesen am 11.12.2026). Ob die Mitteilung als Mail kommt, regelt die
   Einstellung unter https://github.com/settings/notifications, Abschnitt „Actions“: dort **Email** und
   **Only notify for failed workflows** wählen. Die Hilfe sagt nicht sicher, dass das von Haus aus an ist, darum
   einmal nachsehen.
2. **Issue im Repo.** Jeder rote Lauf schreibt den Bericht in ein offenes Issue „Wächter: Fehler auf einer Seite“
   (Kennzeichen `waechter`). Als Besitzer beobachtest du das Repo. Ob dazu eine Mail kommt, regelt auf derselben
   Seite der Abschnitt „Watching“ (dort Email anhaken). Ist der nächste Lauf grün, schließt sich das Issue von selbst.

Im Lauf selbst: Bericht auf Deutsch in der Zusammenfassung, Bildschirmfotos der Fehler als Artefakt `bilder`.

## Eine Seite dazunehmen

Eine neue Seite braucht einen Eintrag in `seiten.json` und sonst nichts:

```json
{
  "name": "Salon Beispiel",
  "url": "https://salon-beispiel.de",
  "text": "Ein Satz, der sicher auf der Startseite steht",
  "unterseiten": [
    { "name": "Impressum", "pfad": "/impressum", "text": "Angaben gemäß § 5 DDG" }
  ],
  "formulare": [
    {
      "name": "Kontaktformular",
      "pfad": "/kontakt",
      "schritte": [{ "klick": "Weiter" }],
      "felder": ["Name", "E-Mail", "Nachricht"],
      "knopf": "Absenden"
    }
  ]
}
```

- `text` darf auch eine Liste sein, dann reicht einer davon (gut für Seiten, die bald ihren Zugangscode verlieren).
- Schritte: `klick` (Knopf oder Link nach Aufschrift), `waehle` (Auswahlfeld), `fuelle` + `mit` (Textfeld), `zeit`
  (erste freie Uhrzeit, blättert bis zu fünf Wochen weiter), `scrolle` (CSS-Auswahl, z. B. `#kontakt form`).
- `knopf` wird nur gesucht, nie geklickt.
- Ausnahmen je Seite oder Unterseite: `konsoleIgnorieren` (Muster für Meldungen, die man nicht beheben kann, z. B. beim
  fremden Shop) und `erlauben` (Adressen, die per POST nur lesen und sonst gesperrt wären). Nur mit Grund benutzen.
- **Adressen, die nicht öffentlich sein sollen** (eine Vorschau vor dem Start): `"url": "geheim:NAME"`. Die Adresse
  kommt dann aus dem Secret `NAME` (`gh secret set NAME -R lngleon/waechter`) und muss im Workflow beim Schritt
  „Seiten prüfen“ unter `env:` stehen. Bericht, Issue und Konsole zeigen statt der Adresse „‹geheim›“. Fehlt das
  Secret, wird die Seite übersprungen. Lokal: `NAME=https://… node pruefen.mjs`. Ein Test verbietet Vorschau-Adressen
  offen in `seiten.json`.
- **Aufsicht einer App von innen:** `"zustand": { "pfad": "/api/zustand", "geheimnis": "KARTENWIRT_ZUSTAND" }`. Der
  Wächter ruft die Adresse mit `Authorization: Bearer <Secret>` auf und erwartet `{ ok, zeitplanVorMinuten, befunde }`.
  Rot, wenn `ok` nicht true ist: Die Aufsicht der App meldet etwas oder ihr Zeitplan steht (dann schickt sie selbst
  keine Mail mehr). Fehlt das Secret, ist die Prüfung in GitHub rot und lokal übersprungen. Erste Gegenstelle:
  Kartenwirt (E-106), sobald es live ist; dort muss `/api/zustand` in Cloudflare Access als Ausnahme stehen.
- Texte vorher auf der echten Seite nachsehen. Danach einmal lokal laufen lassen: `node pruefen.mjs --nur <name>`.

## Lokal

```
npm ci
npx playwright install chromium
npm test                     # Sicherungen
node pruefen.mjs             # alle Seiten
node pruefen.mjs --nur blumen
```

Bericht danach in `ergebnis/bericht.md`, Fotos in `ergebnis/bilder/`.

## Kosten

Keine. Das Repo ist seit 11.12.2026 öffentlich (Leon: „3 a“), dafür sind die Minuten von GitHub Actions ohne
Grenze kostenlos. Vorher war es privat und teilte sich die 2.000 freien Minuten im Monat mit den anderen privaten Repos
von `lngleon`; am 11.12.2026 waren sie verbraucht und kein Lauf startete. Darum steht hier nichts, was nicht
öffentlich sein darf: keine Schlüssel, keine Vorschau-Adressen (die als Secret), keine Pläne zu den Datenbanken.

## Stufe 2

Echte Probebuchungen je Marke sind geplant, aber noch nicht gebaut. Der Plan steht nicht hier, weil er Innenleben der
Datenbanken beschreibt, sondern in Leons Wissens-Repo (`notizen/waechter-stufe-2.md`).
