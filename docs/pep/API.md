# wPEP-Relayer: API und Betrieb (Stand 04.12.2026)

Dienst `wpep-relayer` (`pep-relayer/`, systemd `deploy/pep/wpep-relayer.service`, Umgebung
`deploy/pep/wpep-relayer.env.example` → `/etc/wpep-relayer.env`). API auf `127.0.0.1:3020`, Caddy leitet
`/api/pep/*` weiter. Alle Beträge sind **Dezimal-Strings in Basiseinheiten** (1 PEP = 100 000 000), Zeiten ISO-8601.

## Modi
- `PEP_MODE=preview` (Standard): Knoten lesen, BSC scannen, API. **Keine** Einzahladressen, Gutscheine, Auszahlungen.
- `PEP_MODE=live`: Gutscheine nur mit `PEP_CLAIM_SIGNER_KEY`; Einzahladressen nur mit `PEP_DEPOSITS_ENABLED=true`,
  Auszahlungen nur mit `PEP_PAYOUTS_ENABLED=true`.
- **Halt-Schalter** (DB, `kv.halted`): gesetzt bei `reorg_after_voucher` oder `WrapClaimed` mit unbekannter wrapId.
  Danach keine Gutscheine, keine Auszahlungen, keine neuen Adressen; mit `PEP_PAUSER_KEY` wird `PepWrapClaim.pause()`
  einmal gesendet, sonst steht `pauseNeeded: true` im Status. Aufheben nur von Hand:
  `node dist/index.js unhalt "<warum wieder sicher>"` (protokolliert); Entpausieren auf BSC macht der Admin.

## Endpunkte

`GET /api/pep/status`
```json
{ "mode": "preview|live", "network": "main", "depositsEnabled": false, "payoutsEnabled": false,
  "halted": { "active": false, "reason": null, "since": null }, "pauseNeeded": false,
  "pep": { "ok": true, "chain": "main", "blocks": 1320978, "headers": 1320978, "peers": 8, "synced": true },
  "bsc": { "chainId": 56, "wPEP": "0x…", "pepWrapClaim": "0x…", "pepBridge": "0x…", "cursor": "137421370",
           "tip": "137439146", "claimPaused": false, "bridgePaused": false },
  "feeBps": 80,
  "limits": { "confirmations": 60, "minDepositUnits": "1000000000", "maxClaimUnits": "1000000000000",
              "dailyMintCapUnits": "5000000000000", "minUnwrapUnits": "1000000000" },
  "counts": { "deposits": { "seen": 1 }, "unwraps": { "paid": 3 } },
  "alerts": { "queuedOver1h": 0, "unwrapGap": null, "payoutWaitingFunds": null, "needsReview": 0, "held": 0,
              "invalid": 0, "pauseNeeded": false, "paidUnconfirmed": null, "payoutBlocked": null,
              "payoutFeeHigh": null, "reserveUnreadableSince": null, "undercoverCount": 0, "wpepPauseRequested": false },
  "confirmationTiers": [{ "belowUnits": "10000000000000", "confirmations": 60 }, { "belowUnits": null, "confirmations": 720 }],
  "lastCycle": "…", "pepLastPoll": "…",
  "pauser": { "address": "0x…", "claimRole": true, "bridgeRole": true, "wpepRole": true, "bnbWei": "…", "at": "…" },
  "steps": { "watcher": { "ok": true, "since": "…", "lastOk": "…", "error": null }, "bsc": { … }, "invariants": { … } },
  "invariant": { "ok": true, "reason": null, "cursor": "…", "supplyAtCursor": "…", "explainedSupply": "…",
                 "reserveUnits": "…", "liabilitiesUnits": "…", "ts": "…" },
  "ts": "…" }
```
Prüfung Runde 3: `steps` (je Relayer-Schritt Zustand seit wann), `invariant` (Umlauf-Gleichung + Reserve, A4),
`pauser` (Not-Aus-Schlüssel, nur live) und `pepLastPoll` wertet pep-health als Stillstand/crit aus.
`alerts` wertet `deploy/pep/pep-health.py` aus (needs_review, Lücke, pause_needed, queued > 1 h bei aktiven
Auszahlungen → crit; `paidUnconfirmed` = ids bezahlter Unwraps, deren Tx 30 min nach dem Senden noch unbestätigt,
konfliktiert oder unbekannt ist → crit; held, invalid, zu wenig Hot-Saldo → warn). `/status` und `/reserve` sind 15 s gecacht
(jeder Aufruf fragt sonst Knoten und BSC-RPCs ab).
`feeBps`/Grenzen werden je Durchlauf aus den Verträgen gelesen (`null`, solange BSC noch nie gelesen wurde).

`GET /api/pep/reserve` – öffentlicher Reserve-Nachweis
```json
{ "ts": "…", "hotUnits": "0", "coldUnits": "0", "reserveUnits": "0", "totalSupplyUnits": "0",
  "openUnwrapUnits": "0", "openVoucherUnits": "0", "reviewDepositUnits": "0", "bufferUnits": "0", "liabilitiesUnits": "0",
  "backed": true, "surplusUnits": "0", "coldAddresses": ["9…"], "reserveNote": "Custodial: …" }
```
Hot = bestätigter Saldo der Knoten-Wallet (`getbalance "*" 1`), kalt = watch-only UTXOs der `PEP_COLD_ADDRESSES`,
`totalSupply` live vom wPEP-Vertrag. Gebühren-wPEP sind Teil der Menge und gedeckt.
**Verbindlichkeiten** = `totalSupply` + offene Unwraps (wPEP schon verbrannt, PEP noch nicht bezahlt: queued, paying,
held, needs_review, invalid) + empfangene, noch nicht geprägte Einzahlungen (confirmed, voucher_signed; brutto;
`voucher_signed` nur, wenn `claimed(wrapId)` on-chain noch false ist, damit ein gerade eingelöster Gutschein nicht doppelt
zählt) + Einzahlungen unter Prüfung (`reviewDepositUnits`: orphan, over_cap, below_min).
`backed = reserve ≥ liabilities`, `surplus = reserve − liabilities`. `bufferUnits` = eigene PEP des Betreibers
(Label `reserve-buffer*`, Teil von `hotUnits`), deckt Netzgebühren von Sweep/Nachfüllen (siehe BETRIEB.md).
pep-health meldet ein Defizit erst im zweiten Lauf in Folge als crit (Sweep unterwegs).

`POST /api/pep/deposit-address` Body `{"evm":"0x…"}` →
`{ "pepAddress": "P…", "evm": "0x…(klein)", "confirmations": 60, "minDepositUnits": "…", "maxClaimUnits": "…" }`.
Eine Adresse je EVM-Adresse (wiederverwendet). Fehler: `400 invalid_evm_address`, `403 deposits_disabled`
(Preview/aus), `403 halted`, `403 origin_not_allowed` (fremde Herkunft), `429 rate_limited`
(`PEP_NEW_ADDRESSES_PER_HOUR` für alle zusammen, `PEP_NEW_ADDRESSES_PER_IP_HOUR` je Client-IP, Standard 5; IPv6 je /64).
Vergabe ist serialisiert (Prüfung + `getnewaddress` + Eintrag als Einheit), parallele Anfragen umgehen die Grenzen
nicht. Client-IP: Socket-Partner, `X-Forwarded-For` (letzter Eintrag) nur, wenn der Partner der lokale Caddy ist.

`GET /api/pep/account/:evm`
```json
{ "depositAddress": "P…|null",
  "deposits": [{ "txid": "…", "vout": 0, "amountUnits": "…", "confirmations": 12, "required": 60,
                 "status": "seen|confirmed|voucher_signed|claimed|reorged|orphan|over_cap|below_min", "wrapId": "0x…" }],
  "vouchers": [{ "wrapId": "0x…", "to": "0x…", "amountUnits": "brutto", "feeUnits": "…", "netUnits": "…",
                 "pepTxid": "0x…", "vout": 0, "deadline": 1796500000, "signature": "0x…|null", "claimed": false,
                 "claimable": true, "reason": "null|halted|deposit <status>" }],
  "unwraps": [{ "id": 0, "amountUnits": "netto", "feeUnits": "…", "pepAddress": "P…",
                "status": "queued|paying|paid|held|invalid|needs_review", "pepTxid": "…|null", "evmTx": "0x…" }] }
```
`signature` gibt es nur, solange der Gutschein einlösbar ist (`claimable`: Einzahlung `voucher_signed`, Relayer nicht
angehalten; A17), sonst `null` mit Grund. `required` = nötige Bestätigungen für genau diesen Betrag (gestaffelt, A8).
Einlösen: `PepWrapClaim.claim(to, amountUnits, pepTxid, vout, deadline, signature)` vom Konto `to` aus
(der Vertrag zieht die Gebühr selbst ab). Abgelaufene, nicht eingelöste Gutscheine werden automatisch neu signiert.
`below_min`: bestätigt, aber unter dem Mindestbetrag (Endzustand, kein Gutschein, keine Nachprüfung mehr; manuell).
`invalid` bei Unwraps: Zieladresse ungültig oder eine Adresse der Brücke selbst (`validateaddress` ismine/watch-only).

Bekannte Grenze (bewusst): `/account/:evm` ist ohne Anmeldung abrufbar und zeigt die Zuordnung EVM ↔ Einzahladresse.
Ein Signatur-Zwang brächte keinen echten Schutz: Jeder Claim veröffentlicht `pepTxid` + Empfänger ohnehin on-chain,
und die Gutschein-Signaturen sind wegen `to == msg.sender` für Dritte wertlos.

`GET /api/pep/validate-address?address=…` → `{ "valid": true, "reason": null }`; Gründe z.B. `checksum mismatch
(typo?)`, `character outside base58 …`, `leading 1 (Bitcoin-style address)`, `not a Pepecoin address …`.
Gleiche Regel wie `PepBridge.isValidPepAddress` on-chain, zusätzlich `validateaddress` des Knotens.

CORS: nur `PEP_ALLOWED_ORIGINS` (Standard `https://bridge.bloz.org`). Unbekannte Pfade `404 not_found`.

## Abläufe im Dienst (je `PEP_POLL_MS`, Standard 15 s)
1. Grenzen + Pausenstatus aus den Verträgen; wirksame Gutschein-Obergrenze = min(Env, `maxClaimAmount`).
2. Einzahlungen: `listsinceblock` (Cursor nur = `lastblock`), danach **jede offene Einzahlung, die nicht gemeldet
   wurde, per `gettransaction` nachgeprüft** (unbekannt/conflicted → `reorged`; Gutschein draussen und Tiefe < 60 →
   `reorg_after_voucher` → Halt + Pause).
3. Gutscheine (nur live, nicht im Halt).
4. BSC: `eth_getLogs` über den Endpunkt-Pool (Failover), sonst Blockscan (getBlock + Receipts, höchstens 200 Blöcke).
   Cursor nur bis zum wirklich gescannten Block, 15 Blöcke Abstand zur Spitze. Abgleich: `claimed(wrapId)` für offene
   Gutscheine, `nextUnwrapId()` gegen die DB (Lücke → gezielte Log-Suche nach der ID, sonst Alarm `unwrap_gap`).
5. Auszahlung: `paying` **vor** `sendtoaddress` (Kommentar `wpep-unwrap-<id>`, Netzgebühr vom Betrag abgezogen),
   Wallet nur dafür entsperrt. **Vor jedem Senden** wird die ganze Wallet-Geschichte (`listtransactions "*"`, seitenweise)
   nach dem Kommentar durchsucht: schon bezahlt → `paid` ohne Senden (deckt auch eine aus dem Backup zurückgespielte
   DB). Hängt eine Zeile in `paying`: über den Kommentar aufgelöst, sonst `needs_review` – **nie** zweimal gesendet.
   Knotenfehler −6 (zu wenig Saldo) → wartet in Reihenfolge; −13/−14 (Wallet gesperrt/Passphrase) → nächster Durchlauf;
   −5 → `invalid`; jeder andere Fehler (auch −4, Tx kann trotzdem in der Wallet liegen) → Kommentar prüfen, sonst
   Fehlversuch zählen, nach 3 → `held`, die Schlange läuft weiter. Über `PEP_PAYOUT_MAX_UNITS` bzw. 24-h-Summe
   `PEP_PAYOUT_DAILY_UNITS` → `held`. Freigabe von `held`/`needs_review`: `node dist/index.js release <id> "<Notiz>"`.

`node dist/index.js health` gibt eine JSON-Zeile für pep-health (Exit 0 ok, 1 warn, 2 alarm): Knoten/Peers,
Alter von Durchlauf/BSC-Cursor, Halt, `pause_needed`, `unwrap_gap`, needs_review/held/invalid, Reserve < Menge.

## Tests
- `npm test` (Unit, Fake-Knoten/-Kette), `npx tsc --noEmit`.
- `scripts/e2e.ts`: Regtest-Knoten (verschlüsselte Wallet) + lokale Hardhat-Kette, ganzer Kreis inkl. Reorg-Halt.
- `scripts/fork-test.ts`: Hardhat-Fork von BSC Mainnet gegen die echten Verträge (Admin nur im Fork imitiert).
  Start: `npx hardhat --config hardhat.pep.config.ts node --port 8547 --fork https://bsc-rpc.publicnode.com`.
