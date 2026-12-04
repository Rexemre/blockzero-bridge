# wPEP-Brücke: Fortschritt und Fahrplan

Regel: kein Mainnet-Deploy, keine echte PEP-Verwahrung und kein Liquiditätspool ohne Marlons ausdrückliches Ja
unmittelbar vor dem scharfen Schritt. Arena-Upgrade und USDT (Plappy/Block Runner) nicht anfassen; alles hier im
Zweig `feature/wpep` von `Rexemre/blockzero-bridge`.

## Stufe 1: Knoten + Grundbau (04.12.2026, Task 20261204-134241-dbcd) — erledigt
- Pepecoin Core v1.1.0 auf dem mailcow-VPS (systemd `pepecoind`, SHA-256 geprüft, `deploy/pep/`), synchronisiert;
  Messung 04.12. ~13:15: Kopfzeilen 1 320 567, Blöcke 154 079, ~100 000 Blöcke/min bei frühen (leeren) Blöcken.
- Verträge `contracts/pep/` + Tests `test/pep/` (`npx hardhat --config hardhat.pep.config.ts test`: 11 grün, inkl. Gebühr 0,8 %).
- Relayer-Kern `pep-relayer/` (`npm test`: 9 grün), `scripts/node-check.ts` gegen den echten Knoten: Adressregeln
  stimmen mit `validateaddress` überein, `listsinceblock` läuft.
- Architektur: `docs/pep/ARCHITEKTUR.md`.

## Stufe 2: Durchstich (04.12.2026 abends, Task 20261204-203538-e5a5) — erledigt
Verträge liegen seit 04.12. 14:46 auf BSC 56 (`deployments.pep.json`, Admin übergangsweise Marlons MetaMask, Startblock
137389371). Relayer-Dienst fertig (API, BSC-Scan, Auszahlung, Gutscheine). Ende-zu-Ende statt BSC-Testnet: Pepecoin-Regtest
auf dem VPS + lokale Hardhat-Kette (Einzahlung 250 PEP → Claim 248 + 2 Gebühr → Unwrap 100 → 99,2 PEP ausbezahlt) und
Fork-Test gegen die echten Mainnet-Verträge (Claim, Unwrap-Erkennung, Reorg → Halt + Pause). Ursprünglicher Plan:
1. Knoten fertig synchronisiert prüfen (`pepecoin-cli getblockchaininfo`, blocks = headers).
2. Zweiter Knoten im Pepecoin-Testnetz (`-testnet`, eigener Datadir/Port 44873) oder regtest für Ende-zu-Ende-Tests.
3. Deploy-Skript `scripts/pep/deploy.ts`: WPEP, PepWrapClaim, PepBridge, TimelockController; auf BSC-Testnet 97
   (Testnet-BNB aus Faucet, kein echtes Geld).
4. Relayer-Dienst verdrahten: API (`POST /api/pep/deposit-address`, `GET /api/pep/vouchers/:evm`, `/api/pep/status`),
   Poll-Schleife, BSC-Scan für `WrapClaimed` (→ `claimed`) und `UnwrapRequested` (Blockscan-Muster wie BLOZ, kein
   `eth_getLogs`).
5. Auszahlung (Unwrap) aus der Hot-Wallet mit Idempotenz-Sperre (Status `paying` vor `sendtoaddress`, txid speichern).
6. Ende-zu-Ende: Testnet-PEP einzahlen → Gutschein → claim → unwrap → PEP zurück.

## Stufe 3: Sicherheit + Betrieb — erledigt 04.12.2026 (ausser echte Kaltschlüssel/Safe = Stufe 5)
- `reorg_after_voucher` und unbekannte wrapId → Halt (keine Gutscheine/Auszahlungen) + `PepWrapClaim.pause()` mit
  `PEP_PAUSER_KEY` (ohne Schlüssel Status `pause_needed`); «seen»/«confirmed» per `gettransaction` nachgeprüft.
- Auszahlung idempotent: `paying` vor dem Senden, Wallet-Kommentar + Adresse/Betrag-Abgleich vor jedem Senden,
  `restore-guard`, `release`, 3 Fehlversuche → `held`, Grenzen je Unwrap/24 h.
- Hot-Wallet des Mainnet-Knotens seit 04.12. 19:48 UTC verschlüsselt (leer), Passphrase DPAPI `_privat\wpep\` + VPS-Env + Tresor-Eingang.
- `pep-health.timer` (5 min) und `pep-backup.timer` (täglich 02:40 UTC, age-verschlüsselt, erste Sicherung im Tresor, Commit 5c242ab).
- Kaltreserve 2-von-3 und Rollenübergabe Safe+Timelock als Skripte, im Regtest bzw. Hardhat geprobt (`docs/pep/BETRIEB.md`).
- Unabhängige Prüfung: 2 Runden, 21 Funde (3 hoch: Doppelzahlung nach Restore ×2, Fehlercode −4), alle behoben mit Tests
  (Commits 92416bd, e8f93e5). Tests: Relayer 43/43, Hardhat 20, pep-health 28/28, Web «ALL PASSED».
Ursprünglicher Plan:
1. Kaltreserve 2-von-3 (Schlüsselorte siehe Architektur), watch-only im Knoten, Sweep hot→kalt, Nachfüll-Ablauf mit
   zwei Unterschriften als Skript + Probe im Testnetz.
2. Safe 2-von-3 auf BSC + Timelock 48 h, Rollenübergabe testen (Testnet).
3. `pep-health` (Timer 5 min, analog `bridge-health`): Knoten, Peers, Cursor, offene Gutscheine, Reserve (hot+kalt) vs.
   `totalSupply`, `reorg_after_voucher`, orphan/over_cap.
4. Wallet-Verschlüsselung, Backups (`wallet.dat` + DB) verschlüsselt in den Tresor.
5. Unabhängiger Prüf-Agent (Verträge + Relayer), Funde beheben.

## Stufe 4: Web + Text — erledigt 04.12.2026 als Vorschau
- https://bridge.bloz.org/pep-preview/ live (Relayer `wpep-relayer` im Modus preview: keine Einzahladressen, keine
  Gutscheine, keine Auszahlungen; API `/api/pep/*`). Reserve-Nachweis mit Verbindlichkeiten, Verwahrungs-Erklärung G10,
  Hinweis «nicht PEPE», ethers selbst gehostet, Vertragsadressen fest eingetragen. Finale Adresse /pep erst mit Stufe 5.
Ursprünglicher Plan:
- Seite bridge.bloz.org/pep: Einzahladresse, Gutschein einlösen, Unwrap mit Adressprüfung, öffentlicher
  Reserve-Nachweis, klare Verwahrungs-Erklärung (G10).

## Stufe 5: Mainnet (nur mit Marlons Ja, je Schritt) — BEREIT, wartet auf Ja
0. Go-live-Paket: Pauser-Schlüssel erzeugen + PAUSER_ROLE per Marlons MetaMask (Gas ~0,00001 BNB) + ~0,002 BNB Gas-Vorrat,
   Kaltschlüssel 2-von-3 erzeugen (ein Schlüssel offline bei Marlon), Betreiber-Puffer ~100 PEP, Relayer `PEP_MODE=live`
   mit Signer-Schlüssel, Seite von /pep-preview nach /pep. Checkliste in `docs/pep/BETRIEB.md`.
1. Mainnet-Deploy der Verträge: erledigt 04.12. 14:46 (vor diesem Auftrag).
2. Freigabe echter Einzahlungen mit niedrigen Grenzen (z.B. 10 000 PEP je Gutschein, 50 000 PEP/Tag).
3. Optional Liquiditätspool (Geld, eigenes Ja).
4. Danach Gamehub-Anbindung (Plappy/Block Runner/Arena, eigene Aufträge; erst nach Arena/USDT).

## Restzeit
Stufen 2-4 zusammen etwa 9-12 Arbeitstage, also 2-3 Wochen Kalenderzeit mit Prüfschleifen; Stufe 5 hängt an Marlons
Freigaben. Gamehub-Anbindung zusätzlich 3-5 Tage.

## Nachträge
- 04.12.2026 13:56 Marlon: Gebühr 0,8 % auf Wrap und Unwrap zusätzlich zu den Netzkosten → in `BridgeFee.sol`
  eingebaut (siehe Architektur, Abschnitt Gebühr), Tests decken Brutto/Netto/Treasury und die 3-%-Obergrenze ab.
- Unabhängiger Prüf-Agent 04.12.: führende «1» wurde als Adresse akzeptiert (behoben, on-chain und Relayer),
  Reorg zurück in den Mempool (behoben), Gutschein-Gültigkeit 30 Tage → 72 h, Fensterzähler ehrlich dokumentiert,
  Float-Grenze bei Beträgen über 90 Mio. PEP (wirft jetzt). Offen für Stufe 3: `reorg_after_voucher` pausiert
  PepWrapClaim automatisch; «seen»-Einzahlungen, die aus dem Mempool fallen, per `gettransaction` nachprüfen.

## Stand 04./05.12.2026 nachts (Task 20261204-220913-4f14, Marlons Ja 22:09 zu «live ohne Grenzen», Bedingung: keine offenen schweren Funde)
- Prüfrunde 3 (frischer Agent, `jarvis/state/tmp/wpep-audit3.md`): 27 Funde, davon A1/A2 kritisch, A3-A8 hoch. Behoben
  A3-A14, A16-A20 (Commits 7897c47, 9b18ff1, 063ee5a, 2df0636); Relayer prüft jetzt Umlauf + Reserve jede Runde und vor
  jeder Auszahlung/jedem Gutschein und pausiert bei Abweichung automatisch (Claim, Bridge, bei Fremdprägung auch wPEP).
- Prüfrunde 4 (`jarvis/state/tmp/wpep-audit4.md`): kein Fund mit Geldverlust; B1/B2 (Fehlalarm-Pausen), B3, B5 behoben
  (e775734). A1/A2 = Governance-Risiko wie BLOZ K-1 (Admin-EOA, Schlüssel auch auf dem VPS), braucht Marlons Annahme
  (Bedingungen: kein Pool/Listing, Hot ≤ 20 % sobald Kaltreserve, Kaltschlüssel nie auf dem VPS; bei Pool zuerst Safe+Timelock).
- Not-Aus-Schlüssel 0x4cb17ab0338e182f570ee102bc978411b5c59224: PAUSER auf wPEP/PepWrapClaim/PepBridge, 0.00008 BNB.
- Livegang in einem Lauf: `scripts/pep/golive.py --confirm` (Trockenlauf ohne Flag).
- Offen: A15 Refund-Weg für `invalid`, A21 Backup-Takt, A23 eigener Dienstbenutzer, Push-Alarm, Kaltschlüssel, Puffer.
