# Code signing (F1)

Story F1 (PT-89). Goal: every released `ProductivityAgent.exe` is signed by Techlogic, so SmartScreen, Defender and AppLocker/WDAC policies that trust signed publishers allow it.

## Status

| Part | State |
|---|---|
| Signing step in the release pipeline (F2) | Done: runs when the secrets below exist, verifies `Get-AuthenticodeSignature` is Valid, release notes say signed or unsigned |
| Publisher metadata in the exe (Company, Product, Description) | Done |
| Installer checks the signature and the publisher (F3) | Done: a broken signature or a different publisher stops the install; unsigned is a warning until signing is live |
| Signing identity | **Techlogic to procure** (steps below) |
| Microsoft false-positive submission | **After the first signed release** |

## 1. Get a signing identity (recommended: Azure Trusted Signing)

Lower cost than an EV certificate, no hardware token, works in GitHub Actions. Needs an Azure subscription in Techlogic's name.

1. Azure portal: create a **Trusted Signing account** (region UK South or West Europe).
2. In the account, create an **identity validation** for the organisation (Techlogic Services Ltd). Microsoft verifies the company; allow days to weeks.
3. Once validated, create a **certificate profile** of type *Public Trust*.
4. Create an **app registration** (service principal) and give it the role **Trusted Signing Certificate Profile Signer** on the account.
5. Add these GitHub Actions secrets to the repository:

| Secret | Value |
|---|---|
| `AZURE_TENANT_ID` | Directory (tenant) ID |
| `AZURE_CLIENT_ID` | App registration client ID |
| `AZURE_CLIENT_SECRET` | App registration secret |
| `TRUSTED_SIGNING_ENDPOINT` | For example `https://weu.codesigning.azure.net/` |
| `TRUSTED_SIGNING_ACCOUNT` | Trusted Signing account name |
| `TRUSTED_SIGNING_PROFILE` | Certificate profile name |

Alternative: an OV or EV code-signing certificate on a hardware token or cloud HSM. That needs a different signing step (signtool with the provider's tooling); the rest of the pipeline stays the same.

## 2. Release a signed build

Follow `docs/release-process.md` (bump `AgentInfo.Version`, push tag `agent-vX.Y.Z`). The run log shows `Signature: Valid by CN=Techlogic ...`. Then set `AGENT_SIGNING_PUBLISHER` on the server if the certificate subject does not contain "Techlogic", so installers check the right name.

## 3. Prevent false positives

After the first signed release:
1. Submit the signed exe at https://www.microsoft.com/wdsi/filesubmission as a software developer, category "Incorrectly detected as malware/malicious", with a short description (per-user productivity monitoring agent, installed by the employer).
2. Repeat for the main antivirus vendors customers use, if any flag it.

## 4. Check (acceptance)

On a fresh Windows 11 PC with default Defender settings:
```
Get-AuthenticodeSignature "$env:LOCALAPPDATA\TechlogicProductivity\ProductivityAgent.exe" | Format-List Status, SignerCertificate
```
Status must be `Valid` with the Techlogic publisher, and running the installer must show no SmartScreen prompt.
