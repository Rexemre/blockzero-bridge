# wPEP-Brücke (Wrapped Pepecoin auf BSC): Architektur

Stand 2026-12-04, Zweig `feature/wpep`. Entscheid Marlon 04.12.2026: bauen, als Erweiterung der BLOZ-Bridge-Infrastruktur
(Vorlage: Planungsbericht Task 20261204-132515-5813).

## Grundsatz: verwahrt, nicht trustless (Geld-Regel G10)

Block Zero verwahrt das native PEP. 1 wPEP ist durch 1 PEP in den Wallets von Block Zero gedeckt; das erzwingt kein
Vertrag. Öffentliche Texte sagen genau das: «custodial, held by Block Zero, reserve publicly verifiable». Nie «trustless»,
«decentralized bridge» oder Ähnliches. Kein offizieller Pepecoin-Token; Verwechslung mit dem ERC-20 «PEPE» aktiv
vermeiden (Name «Wrapped PEP (Pepecoin)», Logo/Text mit Pepecoin-Bezug, Hinweis auf der Seite).

## Bausteine

| Teil | Ort | Stand |
|---|---|---|
| Pepecoin-Knoten v1.1.0 (Dogecoin-1.14-Linie), `txindex=1`, `listen=0`, RPC nur 127.0.0.1:33873 | mailcow-VPS, systemd `pepecoind`, Datadir `/opt/pepecoin/data` | läuft seit 04.12., synchronisiert |
| Verträge `WPEP`, `PepWrapClaim`, `PepBridge` | `contracts/pep/`, eigenes Hardhat-Projekt `hardhat.pep.config.ts` (Cancun) | deployt BSC 56 am 04.12.2026 (`deployments.pep.json`), Admin übergangsweise EOA |
| Relayer `wpep-relayer` (eigener Dienst + eigene SQLite, NICHT im BLOZ-Dienst) | `pep-relayer/` | fertig (API `docs/pep/API.md`), VPS `/opt/wpep-relayer`, systemd `wpep-relayer`, Modus preview |
| Web (Wrap/Unwrap-Seite, Reserve-Nachweis) | `web/pep/`, Vorschau bridge.bloz.org/pep-preview/ | live als Vorschau |
| Überwachung (pep-health analog bridge-health) | `deploy/pep/pep-health.py`, Timer 5 min | läuft |

## Ablauf

**Hin (PEP → wPEP):**
1. Nutzer verbindet EVM-Wallet, bekommt eine eigene PEP-Einzahladresse (`getnewaddress "wpep-dep-<evm>"`, Zuordnung in
   `deposit_addresses`). PEP kennt kein Memo, darum Adresse je Nutzer.
2. `DepositWatcher` liest `listsinceblock(cursor, 60)`. Cursor = nur der zurückgegebene `lastblock` (Lehre aus dem
   BLOZ-Cursor-Vorfall Aug 2026), unbestätigte Einzahlungen kommen so beim nächsten Lauf wieder.
3. Bestätigungen nach Betrag (Prüfung Runde 3, A8; PEP ist merge-gemined, ein grosser Parent-Pool kann viele Blöcke
   umschreiben): unter 100 000 PEP 60 (~1 h), unter 1 Mio. 120, unter 10 Mio. 360, darüber 720 (~12 h), Env
   `PEP_CONFIRMATION_TIERS`. Dann Status `confirmed`; unmittelbar vor der Signatur fragt `VoucherIssuer` die Einzahlung
   frisch beim Knoten ab (Tiefe, Adresse/vout/Betrag, keine bestätigte Doppelausgabe, A13) und signiert nur, wenn der
   Watcher in dieser Runde lief und die Geld-Prüfungen (unten) stimmen. Nutzer löst den EIP-712-Gutschein selbst ein:
   `PepWrapClaim.claim(to, amount, pepTxid, vout, deadline, sig)`.
4. `wrapId = keccak256(pepTxid, vout)`: ein Einzahlungs-Output kann on-chain höchstens einmal prägen, auch wenn die
   Datenbank verloren geht oder der Signer-Schlüssel leakt.

**Zurück (wPEP → PEP):**
1. `PepBridge.unwrap(amount, pepAddress)` prüft die Zieladresse vollständig on-chain (base58check: Versionsbyte 56/22 +
   doppeltes SHA-256). Tippfehler wie bei BLOZ-Unwrap 24 und 43 («1» statt «l») scheitern, bevor etwas verbrannt wird.
   Gas ca. 118 000 inkl. Gebühr (gemessen im Test).
2. Gebühr an `feeRecipient`, Rest per `burnFrom` verbrannt, Ereignis `UnwrapRequested(id, user, netto, gebuehr, adresse)`.
   Relayer zahlt netto minus PEP-Netzgebühr aus der Hot-Wallet (Stufe 2/3).

**Sonderfälle (nie automatisch zurückzahlen, sondern prüfen):** `orphan` (Zahlung an Wallet-Adresse ohne Zuordnung),
`over_cap` (über `maxClaimAmount`), `reorged`, `reorg_after_voucher` (Alarm). Eigene Reserve-Auffüllungen nur an
Adressen mit Label `reserve-…` (Lehre aus der Orphan-Falle 22.10.2026).

## Gebühr (Marlon 04.12.2026)

0,8 % (80 bps) auf Wrap und Unwrap, zusätzlich zu den reinen Netzkosten (BNB-Gas zahlt der Nutzer selbst, die
PEP-Netzgebühr der Auszahlung wird vom Auszahlbetrag abgezogen). Umsetzung im gemeinsamen Vertragsteil `BridgeFee`:
- Wrap: Gutschein lautet auf den Brutto-Einzahlbetrag; `claim` prägt brutto minus 0,8 % an den Nutzer und 0,8 % an
  `feeRecipient`. Beispiel 100 PEP eingezahlt: 99,2 wPEP Nutzer, 0,8 wPEP Gebühr, Gesamtmenge 100 = Reserve 100.
- Unwrap: von 20 wPEP gehen 0,16 wPEP an `feeRecipient`, 19,84 werden verbrannt und als PEP ausgezahlt.
- Gebühr bleibt so immer 1:1 gedeckt (Reserve = totalSupply), die Einnahme ist on-chain sichtbar (Ereignisse
  `WrapClaimed(..., fee)`, `UnwrapRequested(..., fee, ...)`). Abrundung zugunsten des Nutzers.
- Änderung durch `FEE_MANAGER_ROLE` **sofort**, ohne Timelock, Obergrenze im Vertrag nur 100 % (Marlon 04.12.2026,
  so deployt; heute hält die Rolle Marlons MetaMask `0x0509…1117`, später der Safe). Die Gebühr steht nicht im
  Gutschein: es gilt die Gebühr zum Zeitpunkt des Einlösens bzw. Unwraps.
- Schutz ohne Neudeploy (Prüfung Runde 3, A7): der Relayer liest jede Runde `feeBps`/`feeRecipient` beider Verträge,
  `claimSigner` und die Grenzen; weicht etwas von den erwarteten Werten ab (`PEP_EXPECTED_*`), hält er an und pausiert
  `PepWrapClaim` und `PepBridge` automatisch. Eine gewollte Gebührenänderung braucht darum zuerst die neue Erwartung in
  `/etc/wpep-relayer.env`.

## Sicherheitsarchitektur

**BSC-Seite**
- Admin aller drei Verträge = `TimelockController` (48 h), Vorschlagender/Ausführender = Safe-Multisig 2-von-3.
- `WPEP`: Admin hat KEIN `MINTER_ROLE` (anders als wBLOZ). Einziger Minter = `PepWrapClaim`, vergeben per Timelock.
- `PepWrapClaim`: Höchstbetrag je Gutschein + feste 24-h-Prägegrenze. Marlon 04.12.2026: keine Grenzen je Einzahlung
  und Tag, darum beide auf 2^128−1 Einheiten («unbegrenzt», kein Überlauf in `mintedInWindow + amount`). Damit ist der
  Signer-Schlüssel ein unbegrenzter Präge-Schlüssel; Ersatz-Schutz siehe «Geld-Prüfungen». Signer-Wechsel per Admin.
- Pausieren sofort (Safe + Pauser-Schlüssel des Relayers, `PAUSER_ROLE`), Entpausieren nur per Admin/Timelock.
- Übergangsstand (Prüfung Runde 3, A1): Admin + Fee-Manager aller drei Verträge ist heute eine einzelne EOA (Marlons
  MetaMask, deren Schlüssel auch als BLOZ-Operator auf dem VPS liegt). Ziel bleibt Timelock 48 h + Safe 2-von-3
  (`scripts/pep/handover.ts`). Bis dahin meldet der Relayer jede `RoleGranted` für MINTER (ausser PepWrapClaim),
  DEFAULT_ADMIN oder FEE_MANAGER an nicht erwartete Konten als Halt + Pause (bei MINTER inkl. wPEP-Transfers).

**Geld-Prüfungen und automatischer Not-Aus (Relayer, Prüfung Runde 3, A3/A4/A6)**
- Jedes `WrapClaimed` muss genau zum Gutschein passen (Status `voucher_signed`, Empfänger, Brutto-Betrag); sonst Halt.
- Umlauf-Gleichung jede Runde, vor jedem Gutschein-Stapel und vor jeder einzelnen Auszahlung: wPEP `totalSupply` am
  BSC-Cursor == Σ `WrapClaimed.amount` − Σ `UnwrapRequested.amount` aller Ereignisse bis zum Cursor (exakt; die
  Gebühr bleibt auf beiden Seiten im Umlauf). Mehr Umlauf = ungedeckte Prägung → Halt + Pause inkl. wPEP.
- Reserve: hot + kalt ≥ Verbindlichkeiten. Eine Unterschreitung stoppt Gutscheine/Auszahlungen sofort, zwei in Folge
  (≈ 30 s) halten an und pausieren `PepWrapClaim` + `PepBridge`. Reserve unlesbar = keine Auszahlung.
- Jeder Halt pausiert automatisch (Pauser-Schlüssel des Relayers). Live-Start nur mit Pauser-Schlüssel, der on-chain
  `PAUSER_ROLE` auf `PepWrapClaim` hat und ≥ `PEP_PAUSER_MIN_BNB` hält; pep-health meldet crit, wenn das Gas knapp wird.
- Grenze: liegt der VPS selbst in fremder Hand (Signer, Pauser, Hot-Wallet-Passphrase und Relayer am selben Ort), helfen
  diese Prüfungen nicht; Schutz dann nur Kaltreserve 2-von-3, wenig PEP heiss und kein Liquiditätspool ohne Ja.

**PEP-Seite (Verwahrung)**
- Hot-Wallet = Knoten-Wallet auf dem VPS (Einzahladressen + Auszahlungs-Vorrat), verschlüsselt seit 04.12.2026.
  Obergrenze z.B. 20 % der Reserve (pep-health warnt). Noch nicht endgültige Einzahlungen (`seen`) zählen weder zur
  Reserve noch zu den Verbindlichkeiten und werden während einer Auszahlung per `lockunspent` gesperrt (A14).
- Kaltreserve = 2-von-3-P2SH-Multisig (`createmultisig`, Adresse beginnt mit «9»/«A»), Schlüssel getrennt: (1) PC
  `_privat` (DPAPI), (2) Tresor/offline bei Marlon, (3) macair. Überschuss wandert regelmässig von hot nach kalt;
  Nachfüllen aus kalt braucht 2 Unterschriften (`signrawtransaction` je Schlüssel, `pepecoin-tx`).
- Kaltadresse als watch-only (`importaddress`) im Knoten, damit Reserve = hot + kalt automatisch messbar ist.

**Prüfspur**
- `audit_log` in der Relayer-DB ist per Trigger append-only (kein UPDATE/DELETE).
- Jede Statusänderung, jeder Gutschein, jede Auszahlung landet dort; später täglicher Export + Reserve-Nachweis
  (`reserve ≥ totalSupply`) öffentlich auf der Seite.

## Bekannte Grenzen
- Kein Audit der Verträge (vor Mainnet: mindestens unabhängiger Prüf-Agent + öffentliche Verifizierung auf BscScan).
- Dogecoin-1.14-Wallet kennt keine Labels im neuen Sinn: Label = «account» (veraltet, funktioniert in v1.1.0).
- GPG-Signatur des Pepecoin-Releases nicht geprüft, nur SHA-256 gegen `SHA256SUMS.asc` (stimmt überein).
- Liquidität (PancakeSwap-Pool) ist Geld und braucht Marlons Ja; ohne Pool ist wPEP nur bridge-intern nutzbar.
