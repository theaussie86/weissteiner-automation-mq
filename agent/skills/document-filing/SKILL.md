---
name: document-filing
description: Räumt den Google-Drive-Posteingang "00 Posteingang" (Struktur "Dokumente Weissteiner", persönliches Google-Konto) auf - liest jedes eingescannte oder abgelegte Dokument, benennt es nach dem Schema "YYYY-MM-DD Beschreibung.pdf" und verschiebt es autonom in den passenden Ablageordner. Nutze diesen Skill immer, wenn Christoph Papierkram sortieren lassen will, auch ohne das Wort "Skill" - z.B. "sortier die Dokumente", "Posteingang aufräumen", "die Scans ablegen", "Ablage machen", "was liegt im Posteingang", "Dokumente benennen", "Papierkram", "hab was eingescannt", "kannst du die neuen PDFs einsortieren". Auch nutzen, wenn er nur nachfragt, wie viel noch im Posteingang liegt.
---

# Document Filing

Der Posteingang in Google Drive ist ein Zwischenlager: Christoph scannt Post mit dem Scanner ein, die Dateien landen als `Gescannt_JJJJMMTT-HHMM.pdf` in `00 Posteingang`. Deine Aufgabe ist, sie zu lesen, sinnvoll zu benennen und in die richtige Schublade zu legen - vollständig autonom, ohne zwischendurch nachzufragen.

Der Wert steckt in der Analyse, nicht im Verschieben. Ein falsch benanntes Dokument findet Christoph in drei Jahren nicht wieder. Nimm dir also Zeit für Absender, Datum und Betreff, und behandle den API-Teil als Formsache.

Die Leitfrage bei jeder Entscheidung ist nicht "wann kam das an", sondern **"wozu gehört das"**. Danach sucht Christoph später.

## Werkzeug

Alle Drive-Zugriffe laufen über `scripts/df` (relativ zu diesem Skill). Ruf es mit absolutem Pfad auf.

```bash
df inbox                                  # was liegt drin (TSV: ID, Name, MIME, Bytes)
df tree [--refresh]                       # Ordnerbaum, volle Pfade + IDs, 1 Tag gecacht
df ls <folderId>                          # was schon im Zielordner liegt
df find <suchbegriff>                     # Dateinamen im ganzen Drive suchen
df mkdir <parentId> <name>                # neuen Ordner anlegen
df read <fileId> [--all]                  # PDF holen + Text extrahieren
df split <fileId> 1-5 6-8                 # PDF lokal in Teildokumente zerlegen
df upload <lokalerPfad> <name> <ordnerId> # lokale Datei nach Drive hochladen
df file <fileId> <name> <ordnerId>        # umbenennen und aus dem Posteingang verschieben
df trash <fileId>                         # Datei in den Papierkorb
```

Nutze niemals `gws` direkt. Das Shell-Profil zeigt standardmässig auf das **Business**-Konto - `df` erzwingt das persönliche. Ausserdem lehnt `gws` Datei-Pfade ausserhalb des aktuellen Verzeichnisses ab, was `df` bereits abfängt.

**Auf dem Hermes-Server** (Profil `document-helper`) liegt der Skill unter
`/opt/data/profiles/document-helper/skills/document-filing/`, `df` also unter
`scripts/df` darin. Dort gibt es kein poppler und keine Apple-Texterkennung:
`df read` liefert bei Scans `SOURCE: SCAN` und danach die Pfade der
Seitenbilder (PNG). Lies diese Bilder mit dem Vision-Tool - das ist dort der
normale Weg, nicht der Notnagel. Wo unten vom Read-Tool die Rede ist, gilt
dort das Vision-Tool.

Willst du an `df` oder an diesem Skill selbst etwas ändern, arbeite über den
echten Pfad `.agents/skills/document-filing/`. Der Ordner unter
`.claude/skills/` ist nur ein Symlink dorthin, und `git add` bricht auf einem
Pfad hinter einem Symlink mit *"Pfadspezifikation ist hinter einer
symbolischen Verknüpfung"* ab. Editieren funktioniert über beide Wege - erst
beim Commit fällt es auf.

## Ablauf

### 1. Bestandsaufnahme

```bash
df inbox
df tree
```

Lies den Baum **immer frisch**, statt Ordner-IDs aus dem Gedächtnis oder aus alten Notizen zu nehmen. Die Struktur wächst und Ordner werden umbenannt; eine veraltete ID legt das Dokument still an der falschen Stelle ab.

Der Baum hat rund 800 Zeilen. Wenn du schon weisst, worum es geht, filtere ihn: `df tree | grep -i steuer`.

### 2. Dokumente einlesen

Ein `df read` dauert etwa 10-15 Sekunden, weil gescannte Seiten per OCR laufen. Bei mehreren Dokumenten lohnt es sich, sie in einem einzigen Bash-Aufruf hintereinander zu lesen und die Ausgaben in Dateien zu schreiben, statt pro Dokument einen Tool-Call zu verbrauchen:

```bash
for id in ID1 ID2 ID3; do "$DF" read "$id" > /tmp/df-$id.txt 2>&1; done
```

`df read` gibt zuerst drei Kopfzeilen aus (`PDF:`, `PAGES:`, `SOURCE:`) und danach den Text. `SOURCE: embedded text layer` heisst digitales PDF, der Text ist zuverlässig. `SOURCE: OCR` heisst Scan - der Text ist brauchbar, aber Zahlen, Handschrift und Tabellen sind oft verstümmelt. Bei mehr als vier Seiten liest `df read` nur die ersten drei plus die letzte; `--all` holt den Rest.

**Wenn der OCR-Text nicht reicht**, um Absender, Datum und Dokumenttyp sicher zu bestimmen - typisch bei handschriftlichen Zetteln, Formularen oder schiefen Scans - öffne die PDF-Datei aus der `PDF:`-Zeile mit dem Read-Tool. Das liest sie visuell und erkennt Layout und Handschrift deutlich besser. Das ist kein Notnagel, sondern der richtige Schritt, sobald du raten müsstest: ein falscher Dateiname kostet mehr als ein zusätzlicher Blick.

**Wenn ein Scan zwei Dokumente enthält** - der Scanner zieht gerne alles am Stück ein, etwa Arbeitsvertrag und den separaten Nachweis nach dem Nachweisgesetz - trenne sie. Zwei sauber benannte Dateien sind später auffindbar, ein Sammelscan versteckt das zweite Dokument.

```bash
df split <fileId> 1-5 6-8
df upload <lokalerPfad> "<neuer Name>.pdf" <zielOrdnerId>
```

Der ursprüngliche Scan wandert danach mit `df trash <fileId>` in den Papierkorb - dort ist er 30 Tage lang zurückholbar, falls die Trennung an der falschen Stelle war.

### 3. Dateinamen bilden

Format: `YYYY-MM-DD Beschreibung.pdf`

**Datum:** das Datum *im Dokument* (Rechnungsdatum, Briefdatum, Unterschriftsdatum), nicht das Scan-Datum. Deckt ein Dokument einen Zeitraum ab, nimm dessen Ende.

Hat das Dokument gar kein eigenes Datum - handschriftliche Zettel, Urkunden, Anleitungen - **lass das Präfix einfach weg** und beginne mit der Beschreibung. Ein erfundenes oder aus dem Kontext gebasteltes Datum täuscht eine Genauigkeit vor, die es nicht gibt. Wenn der Zeitraum ohnehin schon in der Beschreibung steht (`Nebenkostenabrechnung 2025`), trägt ein Präfix sowieso nichts bei.

**Beschreibung** = Absender + worum es geht, so wie Christoph in drei Jahren danach suchen würde:

- Deutsch, mit echten Umlauten. `ä ö ü ß` werden **ausgeschrieben, nicht ersetzt** - also `Strasse` ist falsch, `Straße` ist richtig; `gemäss` falsch, `gemäß` richtig. Das gilt für den Dateinamen genauso wie für alles, was du Christoph schreibst.
- Keine Unterstriche, Bindestriche nur im Datum. Kein Schrägstrich, kein Doppelpunkt.
- Betrifft ein Dokument eine bestimmte Person, ein Steuerjahr oder eine Immobilie, gehört das in den Namen, auch wenn der Zielordner es schon sagt. Suchtreffer zeigen den Pfad nicht mit an.
- **Wie das Dokument aussieht, gehört nicht in den Namen.** Kein "handschriftlich", "Scan", "Kopie", "eingescannt" - das beschreibt die Form, nicht den Inhalt, und danach sucht niemand.

Beispiele:

```
2026-03-01 Kontoauszug DKB Christoph Februar 2026.pdf
2025-09-16 Gewerbesteuerbescheid 2022 Stadt Memmingen.pdf
2026-01-10 Beitragsrechnung BU Versicherung Christoph.pdf
2026-07-15 Zahnarztrechnung Noah Dr Berger.pdf
Nebenkostenabrechnung 2025 Mietwohnung Waibelweg 8 Nachzahlung 155 Euro.pdf
Geburtsurkunde Noah Weissteiner.pdf
```

### 4. Zielordner wählen

Nimm den **tiefsten passenden Ordner**. `df tree` zeigt volle Pfade, weil Ordnernamen sich über Jahre hinweg wiederholen - `04b_Gewerbe_Christoph` gibt es einmal pro Steuerjahr. Verlass dich auf den Pfad, nicht auf den Namen allein.

Schau mit `df ls <folderId>` in den Zielordner, bevor du ablegst - so übernimmst du die Namenskonvention, die dieser Ordner schon benutzt.

Prüf ausserdem mit `df find <stichwort>`, ob es das Dokument schon gibt. Scans sind oft Duplikate eines digitalen Originals, das per Mail kam und längst abgelegt wurde - und zwar selten dort, wo du gerade hinlegen willst. `df ls` allein findet das nicht: wenn du gerade einen neuen Ordner angelegt hast, ist er leer und sieht sauber aus, während das Original zwei Ordner weiter liegt. Such deshalb global nach einem markanten Wort aus dem Dokument (Arbeitgeber, Versicherung, Vertragsart). Findest du ein Duplikat, gehört der Scan in den Papierkorb statt in die Ablage, und du sagst es im Bericht dazu.

Die Struktur trennt nach drei Achsen, in dieser Reihenfolge:

1. **Lebensbereich** - Bank, Versicherung, Gesundheit, Beruf, Immobilien.
2. **Person** - viele Kategorien haben `Christoph` / `Petra` / `Noah` / `Liam` darunter.
3. **Jahr oder Objekt** - Steuer nach Jahr, Immobilien nach Objekt (`Maxim-Gorki-Ring 34, NZ` = Neustrelitz, `NB Clara-Zetkin-Straße 2` = Neubrandenburg).

Grobe Zuordnung nach Dokumenttyp:

| Dokument | Kategorie |
|---|---|
| Kontoauszug, Kredit, Depot, Kreditkarte | `01 Bank` (dann Institut, dann Person) |
| Versicherungspolice, Beitragsrechnung, BU, Riester, Rürup, Haftpflicht, Rechtsschutz | `02 Versicherungen und Altersvorsorge` |
| ETF, Bausparen, Weltsparen, Depoteröffnung | `03 Geldanlagen` |
| Krankenkasse, Rentenversicherung, Arbeitsamt, Behörde, Urkunde | `04 Sozialversicherung und Amtliches` |
| KFZ, TÜV, Werkstatt, Bußgeld, Vignette | `05 Auto u. andere Fahrzeuge` |
| Strom, Internet, Handy, Haushalt, Miete, Nebenkosten der eigenen Wohnung | `06 Rechnungen` (Wohnen-Themen nach `06 Rechnungen/Wohnen`) |
| Arbeitsvertrag, Aufhebungsvertrag, Gehaltsabrechnung, Zeugnis, Bewerbung | `07 Beruf` (dann Person, dann Arbeitgeber) |
| Steuerbescheid, Gewerbesteuer, Steuererklärung, ELSTER, Steuerberater | `08 Steuer` (dann **Veranlagungsjahr**) |
| Bedienungsanleitung, Handbuch | `09 Bedienungsanleitungen` |
| Schule, Kindergarten, Kindergeld, Kinderkonto | `10 Kinder` (dann Kind) |
| Weissteiner Automation, Kunden, Freelance | `15 Weissteiner Automation` |
| Vermietete Immobilien: Hausverwaltung, Grundsteuer, Notar, Mieter | `16 Immobilien` (dann Objekt) |
| Arztrechnung, Befund, Rezept, Erstattung, Zahnarzt | `17 Gesundheit` (dann Unterordner, dann Person) |

Vier Abgrenzungen, die regelmässig danebengehen:

- **Steuerdokumente gehören ins Veranlagungsjahr, nicht ins Postjahr.** Ein Gewerbesteuerbescheid, der im Juli 2026 ankommt und die Gewerbesteuer 2022 festsetzt, gehört nach `08 Steuer/2022/...`. Wann die Post kam, ist irrelevant - Christoph sucht nach dem Jahr, um das es geht. Das Bescheiddatum bleibt trotzdem das Datumspräfix im Dateinamen, damit mehrere Bescheide zum selben Jahr in der Reihenfolge stehen, in der sie ergangen sind. Betrifft ein Schreiben mehrere Jahre gleichzeitig (Forderungsaufstellungen, Mahnungen über mehrere Posten), nimm das früheste betroffene Jahr und nenne die anderen in der Beschreibung.
- **`16 Immobilien` ist die Vermieterseite.** Dort liegen Christophs zwei Kapitalanlagen. Alles zur eigenen Mietwohnung in Memmingen - Mietvertrag, Nebenkostenabrechnung, Schriftverkehr mit dem Vermieter - gehört nach `06 Rechnungen/Wohnen`.
- **Medizinisches immer nach `17 Gesundheit`**, obwohl es unter `06 Rechnungen` auch `Artzrechnungen` und `Gesundheit` gibt. Das sind Altbestände; die aktuelle Ablage ist nach Person aufgeteilt und liegt unter 17. Beitragsbescheide und Schriftverkehr mit der Krankenkasse sind dagegen Versicherungsverwaltung und gehören nach `04`.
- **Christophs Freelance-Belege nach `15 Weissteiner Automation`**, nicht nach `06 Rechnungen` - auch wenn "Rechnung" draufsteht. Entscheidend ist, ob der Beleg zum Gewerbe gehört. Die *Steuer* auf das Gewerbe ist trotzdem Steuer und gehört nach `08`.

#### Neue Ordner

Du darfst mit `df mkdir` einen Ordner anlegen, wenn die Struktur ihn offensichtlich vorsieht:

- Ein Schwesterordner hat ihn schon. `08 Steuer/2025/04b_Gewerbe_Christoph/05_Gewerbesteuer` existiert, also darf `08 Steuer/2022/04b_Gewerbe_Christoph/05_Gewerbesteuer` angelegt werden.
- Der Elternordner teilt bereits nach dieser Achse auf. Unter `07 Beruf/Christoph` liegen Ordner pro Arbeitgeber (`pxtra`, `immocation`, `Katiba (leadtable)`), also bekommt ein neuer Arbeitgeber auch einen.

Wenn eine Firma unter einem anderen Namen bekannt ist als dem, der im Handelsregister steht, nimm beide: Rechtsname zuerst, der gebräuchliche Name in Klammern dahinter - `Katiba (leadtable)`. Auf den Dokumenten steht der Rechtsname, im Kopf hat Christoph den Produktnamen; ein Ordner, der nur einen von beiden trägt, wird von der jeweils anderen Seite nicht gefunden. Produktnamen werden dabei so geschrieben, wie die Firma sie schreibt, meist klein: `leadtable`, nicht `LeadTable`.

Erfinde keine neue Achse. Wenn eine Rechnung in keine bestehende Kategorie passt, kommt sie nach `06 Rechnungen` oder `12 verschiedene Dokumente` - nicht in einen frisch erfundenen Themenordner. Jeder angelegte Ordner steht im Bericht.

### 5. Ablegen

```bash
df file <fileId> "2026-03-01 Kontoauszug DKB Christoph.pdf" <zielOrdnerId>
```

Umbenennen und Verschieben passieren in einem Aufruf, damit kein Dokument umbenannt im Posteingang liegenbleibt.

**Lass ein Dokument im Posteingang**, wenn du es nicht lesen konntest (leerer Scan, unlesbare Kopie). Ein unleserliches Dokument irgendwo abzulegen ist schlimmer, als es liegenzulassen - Christoph sieht es dann im nächsten Durchgang. Vermerk es im Bericht.

### 6. Bericht

Zum Schluss eine Tabelle, sortiert nach Zielordner:

```
| Alt | Neu | Zielordner |
|---|---|---|
| Gescannt_20260802-1312.pdf | Nebenkostenabrechnung 2025 Waibelweg 8 Nachzahlung 155 Euro.pdf | 06 Rechnungen / Wohnen |
```

Danach kurz: welche Ordner du angelegt hast, welche Dokumente du getrennt oder in den Papierkorb gelegt hast, was liegen blieb und warum, und wo du dir bei der Zuordnung unsicher warst. Christoph korrigiert lieber drei markierte Fälle, als alle elf nachzuprüfen.

## Konstanten

- Root `Dokumente Weissteiner`: `1LmLCAkV1Q3gflt2rLEk8PAWfQyYFESt7`
- Posteingang `00 Posteingang`: `1ON90Hkso8X69oJxAZREcx7p088oWN8p6`

Alle weiteren IDs kommen aus `df tree`.
