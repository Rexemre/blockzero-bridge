# wPEP: Nutzer-Akquise nach dem Reddit-Bann (Stand 05.12.2026)

Ziel: Leute, die aktiv nach Pepecoin (PEP) suchen, finden https://bridge.bloz.org/pep/.
Randbedingungen: Block Zero ist in r/pepecoin gebannt (kein neues Konto zum Umgehen: Bann-Umgehung bringt Plattform-weite Sperren),
Bitcointalk-Posts blockt die Agenten-Sicherheitsprüfung, CoinGecko/CMC gibt es nur mit Handelsmarkt (= Pool, widerspricht der Live-Bedingung
«kein Pool/Listing ohne Safe+Timelock»). Texte: custodial, nie «trustless», nie Rendite-/Kursversprechen, Gebühr 0,8 %.

## Was Hashtags leisten (Antwort auf Marlons Frage)
Hashtags wirken nur innerhalb einer Plattform, nicht plattformübergreifend; wer auf X nach #Pepecoin sucht, sieht nur X-Posts.
- X: #Pepecoin #PEP #wPEP #BNBChain (max. 2-3 je Post). Suche «Pepecoin bridge» / «wrap Pepecoin» zeigt, wer Bedarf äussert.
- Mastodon (@blockzero_bloz, 1 Post/Tag, jeder 5. mit Link): Hashtags sind dort der Hauptweg zur Entdeckung: #Pepecoin #PEP #BSC #crypto.
- Bluesky (VPS-Bot, Limits aktions_limit.json): #Pepecoin wird gesucht, nur eigene Posts, keine Massen-Antworten.

## Wege, geordnet nach Wirkung (alle gratis, alle in den Schutzregeln werbe_schutz/aktions_limit)
1. Google/Bing-Suche: SEO der Seite live (Title/H1/Canonical/JSON-LD), Sitemap bloz.org + /pep/sitemap.xml. Offen: Marlon verifiziert
   bridge.bloz.org in der Search Console und reicht /pep/sitemap.xml ein (kein Zugang für Agenten).
2. Eigene Erklärtexte, die für «how to wrap Pepecoin on BSC» ranken: ein Medium-Artikel (@blockzerochain) und ein Paragraph-Beitrag (@blockzero)
   mit Link auf /pep/; ein YouTube-Short + Erklärvideo «Pepecoin auf BSC» (Kanal Block Zero, Tagestakt vorhanden). Titel enthält «Pepecoin».
3. Eigene Social-Posts (X-Kampagne 2/Tag, Mastodon 1/Tag, Bluesky) abwechselnd mit wPEP-Thema; jeder 2. Post visuell (Social-Richtwerte).
4. Pepecoin-Discord (r/Pepecoin-Server) und X-Antworten auf Fragen wie «wie bekomme ich PEP auf BSC»: nur hilfreiche Einzelantworten, erst Regeln
   des Servers lesen; wegen Bann in r/pepecoin zuerst Marlons Ja (öffentliche Kommunikation, Ruf-Risiko).
5. Pepecoin-News-/Verzeichnisseiten (Community-Projekte, z.B. pepecoin-news): freundliche Mail/Formular mit Link und Sachangabe.
6. Nicht: Bann umgehen, Zweitkonten, DM-Werbung (DMs 0 ohne Ja), Pool/Listing ohne Safe+Timelock.

## Messung (Pipeline-Beleg)
Wirkung nur an Zielhandlungen messen, nie an Besuchen: Wrap-Anfragen/Einzahlungen im Relayer (API 127.0.0.1:3020 /api/pep/*, DB des
pep-relayer), Tool `python tools\wachstumskreis.py zeige blockzero` und `kanal_lernkreis.py zeige blockzero`. Vor jedem Post `kanal_lernkreis.tor`.
Erste Messung: nicht geprüft (Relayer-DB nicht ausgewertet in diesem Lauf); Nullstand der Seite ist seit Live 05.12. 00:24 unbekannt.
