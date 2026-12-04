# wPEP-Brücke: Betriebshandbuch

Stand 04.12.2026. Verwahrte Brücke (G10): Block Zero hält das PEP, 1 wPEP = 1 PEP Reserve. Alles läuft auf dem
mailcow-VPS `root@217.160.46.61`; Ops-Skripte liegen dort in `/opt/wpep-ops/` (Quelle: `deploy/pep/`).

## Dienste und Timer (VPS)
| Einheit | Zweck | Ort |
|---|---|---|
| `pepecoind.service` | Pepecoin Core v1.1.0, Datadir `/opt/pepecoin/data`, RPC 127.0.0.1:33873, Hot-Wallet | dauerhaft |
| `wpep-relayer.service` | Relayer + API 127.0.0.1:3020 (`/api/pep/*`) | siehe `pep-relayer/`, Fork A |
| `pep-health.timer` | alle 5 min `pep-health.py` → `/var/lib/pep-health/status.json`, `events.jsonl` | Timer |
| `pep-backup.timer` | täglich 02:40 UTC `pep-backup.sh` → `/var/backups/wpep/pepbackup-*.age` (14 Stück) | Timer |

Timer sind keine Dauerprozesse; Stand: `systemctl list-timers 'pep-*'`. pep-health schickt nichts per Telegram
(Regel TELEGRAM_NUR_ANTWORTEN), Jarvis liest `status.json`. Test offline: `python deploy/pep/test-pep-health.py`
(17 Fälle), Probe live: `python3 /opt/wpep-ops/pep-health.py --dry-run`. Schwellen in `/etc/pep-health.env`.

## Wallet-Verschlüsselung (erledigt 04.12.2026 19:48 UTC)
- `encrypt-wallet.sh` hat die Mainnet-Knoten-Wallet verschlüsselt (Wallet war leer, txcount 0). Neuer HD-Seed
  `b7c82099…`; Sicherung `wallet-post-encrypt-20261204-194736.dat` im Knoten-Backupordner, die unverschlüsselte
  Vor-Kopie wurde mit `shred` entfernt.
- Passphrase an drei Orten, nie im Klartext in Git/Log: PC `_privat\wpep\wallet-passphrase.dpapi`, VPS
  `/etc/wpep-relayer.env` (`PEP_WALLET_PASSPHRASE`, chmod 600), Tresor-Eingang «wPEP Hot-Wallet Passphrase» (wird
  beim nächsten Tresor-Entsperren eingemischt). Abgleich: `python scripts/pep/wallet-passphrase.py pruefen`.
- Der Relayer entsperrt nur kurz (`walletpassphrase pw 10`) für Auszahlung/`keypoolrefill`, danach `walletlock`.
  pep-health warnt, wenn die Wallet länger als 120 s entsperrt bleibt, und meldet crit, wenn sie im live-Modus
  unverschlüsselt ist.
- Pepecoin v1.1.0 schreibt `backupwallet` immer in `<datadir>/backups/`, egal welcher Pfad übergeben wird.

## Backups und Wiederherstellung
- VPS täglich: `backupwallet` + `sqlite3 .backup` der Relayer-DB → tar.gz → Tresor-Eingangs-Eintrag (JSON) →
  `age -R /etc/wpep-backup.recipient` (Tresor-Eingangsschlüssel `age1mnen9…flpztw`). Arbeitskopie nur in `/dev/shm`.
- PC: `<jarvis-venv>\python.exe scripts\pep\backup-pull.py` holt das neueste Backup nach `_privat\wpep\backups\`
  (14 Stück), entschlüsselt es zur Probe im Speicher (Prüfsummen, `wpep/wallet.dat`, Wallet verschlüsselt) und legt es
  bei geänderter Wallet oder nach 7 Tagen in `tresor/eingang/` (älteres pepbackup dort wird ersetzt) und pusht.
  Beim nächsten Tresor-Entsperren wird es als Eintrag «wPEP Backup (neuester)» übernommen.
- Wiederherstellen: Eintrag öffnen (`tresor.py get "wPEP Backup (neuester)" --reveal`, nur mit Marlons Ja) oder die
  .age-Datei mit dem Eingangsschlüssel entschlüsseln; Feld `tar_gz_b64` base64-dekodieren, `tar xzf`; Knoten stoppen,
  `wallet.dat` nach `/opt/pepecoin/data/` (Besitzer `pepecoin`, chmod 600), starten, Passphrase aus Eintrag
  «wPEP Hot-Wallet Passphrase»; DB nach `/opt/wpep-relayer/data/wpep-bridge.db`, dann Relayer **im Halt** starten:
  `PEP_START_HALTED=true` in `/etc/wpep-relayer.env`, `systemctl start wpep-relayer`. Die DB kann bis 24 h älter sein
  als Wallet und Kette. **Doppelzahlungs-Gefahr:** Unwraps, die nach dem Backup bezahlt wurden, stehen in der alten DB
  noch als `queued` (oder werden beim BSC-Nachscan neu angelegt). Wurde auch `wallet.dat` zurückgespielt, fehlt der
  Kommentar `wpep-unwrap-<id>` dieser Zahlungen (er ist nur Wallet-Metadatum, nicht on-chain). Der Relayer erkennt sie
  dann nur noch über Zieladresse + Betrag (netto minus höchstens `PEP_PAYOUT_MAX_FEE_UNITS`, Fenster
  `PEP_PAYOUT_MATCH_WINDOW_H`); passt eine Sendung zu mehreren offenen Unwraps, gehen sie auf `needs_review`. Das ist
  ein Sicherheitsnetz, keine Garantie. Ablauf darum immer:
  1. Relayer im Halt starten (oben).
  2. `cd /opt/wpep-relayer && node dist/index.js restore-guard <aktueller BSC-Block> "Restore <Datum>"`: alle
     `queued`/`paying`-Unwraps bis zu diesem Block (auch später nachgescannte) → `needs_review`, volle Wallet-Neuindizierung.
  3. Abgleich je Unwrap: Explorer/Wallet (`listtransactions`) nach einer Sendung an `pep_address` suchen; gezahlte mit
     txid in der Prüfspur notieren (der Relayer setzt sie beim nächsten Lauf über Adresse + Betrag selbst auf `paid`).
  4. Nur nachweislich unbezahlte einzeln freigeben: `node dist/index.js release <id> "nie gezahlt, geprüft am …"`.
  5. `PEP_START_HALTED` entfernen, `node dist/index.js unhalt "Restore geprüft"`, Dienst neu starten.
  HD-Wallet: auch ein älteres Backup nach der Verschlüsselung enthält alle späteren Einzahladressen (gleicher Seed),
  die DB-Zuordnung EVM ↔ Adresse steht aber nur im DB-Backup bzw. im Label `wpep-dep-<evm>` der Adresse.

## Start-Sperren (Prüfung Runde 3)
Der Relayer startet nicht, wenn: ein anderer `serve` dieselbe DB hält (Lease, A11; Herzschlag älter als 90 s wird
übernommen), die DB zu einer anderen Kette/anderen Verträgen gehört (A12: Neudeploy = neue DB), die DB neu ist, die
Wallet aber schon Buchungen hat (A20: Backup zurückspielen, nur nach bewusstem Neuaufbau einmal `PEP_INIT_DB=1`), oder
im live-Modus Pauser-Schlüssel, `PAUSER_ROLE` auf `PepWrapClaim`, `PEP_PAUSER_MIN_BNB` oder der Signer fehlen (A6).
`journalctl -u wpep-relayer -n 20` zeigt den Grund.

## Automatischer Not-Aus
Jeder Halt (Reorg nach Gutschein, unbekannter/abweichender Claim, Umlauf-Gleichung verletzt, Reserve zweimal unter
den Verbindlichkeiten, unerwartete Gebühr/Signer/Grenze/Rolle) pausiert sofort `PepWrapClaim` und `PepBridge`; bei
Hinweis auf ungedeckte Prägung zusätzlich `WPEP` (alle Transfers). Status: `/api/pep/status` → `halted`, `invariant`,
`steps`, `pauser`; Prüfspur `audit_log`. Nach Klärung: Ursache beheben, `node dist/index.js unhalt "<Notiz>"`
(setzt auch die Pause-Merker zurück), dann entpausiert der Admin die Verträge.

## Auszahlungen: held / needs_review
- `held`: über Einzel-/Tagesgrenze oder 3 Fehlversuche ohne Wallet-Tx (z.B. «Transaction too large», weil die
  Hot-Wallet aus vielen kleinen Einzahlungen besteht). Prüfen, Ursache beheben, dann
  `cd /opt/wpep-relayer && node dist/index.js release <id> "<Notiz>"` (Prüfspur). Tagesgrenze-Fälle nach Ablauf des
  24-h-Fensters freigeben.
- `needs_review`: Absturz zwischen `paying` und txid ohne Wallet-Eintrag, mehrdeutige Zuordnung (eine Sendung passt
  zu zwei offenen Unwraps), Restore-Schutz oder eine konfliktierte Auszahl-Tx (`confirmations < 0`). Erst
  Wallet/Explorer prüfen, ob doch gezahlt wurde. `release` prüft vor dem Senden nochmals Kommentar und Adresse+Betrag,
  ersetzt aber nicht den Blick in die Wallet. Konfliktierte Tx: erst `abandontransaction` im Knoten, dann `release`.
- Alarm `paidUnconfirmed` (pep-health crit): eine als `paid` markierte Auszahlung ist 30 min nach dem Senden noch
  unbestätigt, konfliktiert oder der Wallet unbekannt. Tx im Explorer prüfen; nie blind neu senden. PEP kennt kein
  SegWit, eine Auszahl-Tx kann formbar sein (andere txid, gleicher Inhalt): immer nach Zieladresse + Betrag im Explorer
  suchen, nie nur nach der txid (A18). Der Relayer holt vor jedem «bezahlt» die Bestätigungen frisch.
- Ohne Auszahlgrenzen (Marlon 04.12.2026) wartet ein Unwrap, der grösser als der Hot-Saldo ist, auf Nachfüllen aus
  kalt (`payout:funds`), kleinere dahinter werden weiter bezahlt (A16). Netzgebühr je Auszahlung steht im
  `audit_log` (`payout_fee`); über `PEP_PAYOUT_MAX_FEE_UNITS` → `payout:fee_high` (A19, Knoten-Obergrenze `maxtxfee`).
- UTXO-Konsolidierung: der regelmässige Sweep hot → kalt (`cold-reserve.py sweep`) fasst die vielen kleinen
  Einzahlungs-UTXOs zusammen; Nachfüllen aus kalt bringt wenige grosse UTXOs zurück. Darum bleiben grosse
  Auszahlungen klein genug für eine Transaktion.

## Betreiber-Puffer (Reserve-Überschuss)
Sweep hot → kalt und Nachfüllen kalt → hot kosten PEP-Netzgebühren, die die Reserve verringern, ohne dass die
Verbindlichkeiten sinken. Ohne Puffer meldet der Reserve-Nachweis nach dem ersten Sweep dauerhaft «nicht gedeckt».
Darum vor Livegang (Teil der Stufe-5-Freigabe, Geld = Marlons Ja) eigene PEP als Puffer einzahlen, z.B. 100 PEP an
eine Adresse aus `getnewaddress "reserve-buffer"` (Label beginnt mit `reserve-`, der Relayer wertet sie nicht als
Einzahlung). `/api/pep/reserve` weist sie als `bufferUnits` aus (Teil von `hotUnits`). pep-health warnt, wenn der
Überschuss unter `MIN_SURPLUS_PEP` (in `/etc/pep-health.env`, beim Livegang z.B. 20) fällt → Puffer nachfüllen.
Einzahlungen unter Prüfung (`orphan`, `over_cap`, `below_min`) zählen als Verbindlichkeit, bis sie geklärt sind.

## Bekannte Grenzen der API
- Neue Einzahladressen: globale Grenze `PEP_NEW_ADDRESSES_PER_HOUR` (60) und je Client 5/h (IPv4 je Adresse, IPv6 je
  /64). Die Zähler je IP liegen nur im Speicher (Neustart setzt sie zurück). Wer viele IPv4-Adressen oder /64-Netze
  hat, kann die globale Grenze ausschöpfen und neue Nutzer bis zu einer Stunde aussperren (keine Geldgefahr). Caddy hat
  auf dem VPS kein `rate_limit`-Modul (Standard-Build); bei Missbrauch Grenze senken, Angreifer-Netze in Caddy per
  `remote_ip`-Matcher sperren oder Adressvergabe an eine EVM-Signatur binden.

## Kaltreserve 2-von-3
Ablauf, Befehle und Regtest-Beleg: `deploy/pep/cold-reserve.md`. Mainnet-Kaltschlüssel sind noch NICHT erzeugt
(Stufe 5: Schlüssel 2 gehört zu Marlon). Regel: Hot ≤ 20 % der Reserve, Überschuss per Sweep nach kalt, Nachfüllen
nur mit zwei Unterschriften an verschiedenen Orten.

## Rollen BSC
Heute (Übergang): Admin + Fee-Manager + Gebühren-Empfänger = Marlons MetaMask `0x0509…1117`, Pauser = Guardian
`0x243f…8196`, Claim-Signer `0x13d6…cb12`. Ziel: Admin = Timelock 48 h (Proposer/Executor = Safe 2-von-3), Safe direkt
Fee-Manager + Pauser + Gebühren-Empfänger. `scripts/pep/handover.ts` druckt die 15 Transaktionen für MetaMask
(schickt auf Mainnet nie selbst), prüft Timelock-Verzögerung ≥ 48 h und Safe als Proposer; `verifyHandover` prüft den
Endzustand. Test: `npx hardhat --config hardhat.pep.config.ts test` (Datei `test/pep/handover.test.ts`).

## Notfall
1. **Pausieren** (sofort, ohne Timelock): Guardian oder Safe ruft `pause()` auf `PepWrapClaim` (stoppt Prägen), bei
   Bedarf `PepBridge` (stoppt Unwraps) und `WPEP` (stoppt alle Transfers). Der Relayer hält sich bei
   `reorg_after_voucher` selbst an (`halted`: keine Gutscheine, keine Auszahlungen) und pausiert `PepWrapClaim` nur,
   wenn ihm ein Pauser-Schlüssel gegeben ist; sonst meldet er `pause_needed` (pep-health crit) und ein Mensch pausiert.
2. **Hot-Wallet sperren**: `python3 /opt/wpep-ops/peprpc.py walletlock`; Relayer stoppen: `systemctl stop wpep-relayer`.
3. **`halted` zurücksetzen nur nach Prüfung**: betroffene Einzahlung(en) mit `gettransaction`/Explorer prüfen, ob der
   Gutschein schon eingelöst wurde (`claimed(wrapId)` on-chain) und ob die Reserve die Menge deckt
   (`/api/pep/reserve`, pep-health `reserve:backed`). Fehlbetrag zuerst ausgleichen (Geld: nur mit Marlons Ja), dann
   halted im Relayer zurücksetzen und Entpausieren (Admin bzw. später Timelock 48 h).
4. Entpausieren auf BSC geht nur über den Admin (heute Marlons MetaMask, später Timelock).

## Go-live-Checkliste Stufe 5 (jeder Punkt mit Marlons Ja, wo Geld/Mainnet)
Marlon 04.12.2026 22:09: Mainnet ohne Grenzen je Einzahlung/Tag, nach unabhängiger Prüfung Runde 3.
- [ ] Pauser-Schlüssel (eigene Adresse, ≥ 0,002 BNB) per Admin `grantRole(PAUSER_ROLE)` auf PepWrapClaim, PepBridge
      und WPEP; Schlüssel nur im Tresor + `/etc/wpep-relayer.env` (`PEP_PAUSER_KEY`).
- [ ] `setLimits(2^128−1, 2^128−1)` auf PepWrapClaim (unbegrenzt); im Env `PEP_MAX_CLAIM_UNITS`,
      `PEP_PAYOUT_MAX_UNITS`, `PEP_PAYOUT_DAILY_UNITS` entfernen, `PEP_EXPECTED_*` setzen (Vorlage
      `deploy/pep/wpep-relayer.env.example`).
- [ ] `pepecoin.conf`: `paytxfee=0.01`, `maxtxfee=1.0`, Knoten neu starten.
- [ ] Relayer auf `live` (Einzahlungen + Auszahlungen an, Signer-Schlüssel), Start-Sperren grün, Probe hin und zurück.
- [ ] Reserve-Nachweis auf bridge.bloz.org/pep zeigt hot + kalt ≥ Verbindlichkeiten, pep-health `ok`.
- [ ] Später: Kaltschlüssel 2-von-3 (`cold-reserve.py setup`), Safe 2-von-3 + Timelock 48 h (`handover.ts`), danach
      `PEP_EXPECTED_ADMINS` um Timelock/Safe ergänzen.
