# QA takımı için skill planı

> **Historical note (v1, 25–26 Nov 2026).** This is the v1-era skills plan,
> kept in Turkish as it was written. It describes the v1 Claude Code team
> (`run-agent.sh`, `.claude/agents/`, the phase gates), which is no longer in
> this repository, so files it names, such as `gates/phase-6c.test.ts` and
> `scripts/lead-check.ts`, are gone. Its verified facts are cited by
> [adr/pinned-context-vs-agent-skills.md](adr/pinned-context-vs-agent-skills.md):
> v2 pins each role's context in the orchestrator and denies the skill tool to
> every role instead of loading skills.

Kaynak: sahibin Uber yazısından (23 Kasım 2026, "How Uber Evals 1 Million Agent Skill Invocations a Month") çıkardığı kurallar, takımın beş rol dosyası ve 2026-11-25'teki dört gerçek koşu. Sahip 2026-11-25'te sırayı onayladı.

## İlke

Rol dosyası (`.claude/agents/<rol>.md`) "nasıl çalışırım" kısmını tutar ve projeden bağımsızdır. Proje bilgisi skill'lerde durur. Yeni bir projede rol dosyaları aynı kalır, skill'ler yazılır.

## Doğrulanan gerçekler (2026-11-25, Claude Code 2.1.330, Haiku ile deneme koşuları, toplam birkaç sent)

| Soru | Sonuç |
|---|---|
| Bugünkü takım koşusu skill görüyor mu? | **Hayır.** `run-agent.sh` `--disable-slash-commands` ile başlatıyor; skill hiç yüklenmiyor ve ajan hata da vermiyor. |
| Bayrak kalkınca proje skill'i çalışıyor mu? | Evet. `.claude/skills/<ad>/SKILL.md` yükleniyor ve kullanılıyor. |
| `dontAsk` modunda skill için izin kuralı gerekiyor mu? | Hayır. Skill aracı izin listesinde olmasa da çalışıyor. Allow listesi skill'leri **kısıtlamıyor**. |
| Sahibin kişisel skill'leri (`~/.claude/skills`) takıma görünüyor mu? | Hayır. `--setting-sources project,local` onları dışarıda tutuyor. |
| Claude Code'un yerleşik skill'leri görünüyor mu? | **Evet:** dataviz, update-config, keybindings-help, code-review, simplify, ship-local, steward, fewer-permission-prompts, loop, schedule, claude-api, run, plugin-authoring, init, security-review. |
| Yerleşik skill'ler kapatılabiliyor mu? | Evet. Rolün izin dosyasındaki `deny: ["Skill(<ad>)"]` kuralı çağrıyı engelliyor ve red kaydı düşüyor. İsimler listede görünmeye devam ediyor. |
| Ajan tanımındaki `skills:` ön yüklemesi işe yarıyor mu? | `--agent` ile başlatılan ana oturumda hayır, bayrak açık da olsa kapalı da olsa. |
| Lead'in `node scripts/lead-check.ts` komutu reddediliyor mu? | **Hayır.** Lead'in izin dosyası ve workspace hook'u ile, `--agent qa-lead` ile ve onsuz denendi. Düz hâli, `2>&1`, `| head`, `cd … &&`, `ls`, `cat`, `wc` hepsi çalıştı. Round 4 incelemesindeki "Bash was denied" cümlesi büyük olasılıkla round 3'ten taşınmış: Lead aynı dosyayı güncelliyor ve round 3'te script workspace'te yoktu. Brief artık incelemenin her turda sıfırdan yazılmasını ve lead-check çıktısının yapıştırılmasını istiyor. `denials.log` bir sonraki gerçek koşuda kesin cevabı verecek. |

## Engel: gate 6C (2026-11-25'te sahip kaldırdı, bayrak `run-agent.sh`'tan çıktı)

`gates/phase-6c.test.ts:112`, ajan komutunda `--disable-slash-commands` bayrağının olmasını şart koşuyor. Bu bayrağın amacı sahibin kişisel skill'lerini dışarıda tutmaktı. Bu iş artık `--setting-sources project,local` ile yapılıyor (yukarıda doğrulandı). Bayrak kalkmadan takım hiçbir skill kullanamaz. Gate'i yalnızca sahip değiştirir:

1. `gates/phase-6c.test.ts:112` satırındaki listeden `'--disable-slash-commands', ` öğesini sil.
2. `OWNER_GATES_UPDATE=1 node gates/verify.mjs --update`

Bundan sonra süpervizör `run-agent.sh`'tan bayrağı kaldırır, `scripts/test/run-agent-auth.test.ts`'i ve dokümanları günceller (`mock-project-decisions.md`, `mock-project-guide.md`).

## Sıra

1. **test-environment** ve **classify-failures** skill'leri. Kaynakları repoda `scripts/bench/skills/<ad>/` altında durur, `installApp` bunları workspace'in `.claude/skills/` klasörüne kopyalar. Beş rolün izin dosyası yerleşik skill'leri `deny` ile kapatır.
2. **Papercut kaydı:** `docs/qa-team/papercuts.md`. Her rol yalnızca bu dosyaya satır ekleyebilir: neye takıldı, ne eksikti. Reddedilen komutlar zaten `denials.log`'a gidiyor.
3. **Karşılaştırma:** aynı senaryo (baseline-clean, sonra payment-outage) skill'li ve skill'siz koşturulur. Ölçülenler: skor, süre, maliyet, red sayısı. Tur başına yaklaşık $1,6 ve 5-6 dakika, abonelik limitinden. Araç sırasını kontrol etmek için koşu çıktısının `stream-json` biçiminde alınması ayrı bir iş.
4. Sonra flaky-triage (tekrar koşturmayı bir script yapar), cite-sources, reproduce-bug, draft-ticket.

## Skill kuralları (Uber'den)

- Açıklama net ve kısa olmalı, çünkü her zaman yüklü. Gövde 500 satırın altında kalmalı.
- Skill'in değeri, ajanın kendi bulamayacağı bilgide. Ajanın zaten okuyabildiği şeyi tekrar etmemeli.
- Tekrar eden adım script'e verilir, LLM'e verilmez.
- Kısaltma da test edilir: fazla kelime performansı düşürebilir.

## Açıldı (2026-11-25 akşam)

- Bayrak kalktıktan sonra bir engel daha çıktı: `--agent` ile başlayan ajan yalnızca tanımındaki `tools:` listesindeki araçları kullanabiliyor. Listede `Skill` yoksa skill'leri hiç göremiyor (deneme klasöründe doğrulandı). Sahip beş ajan tanımına `Skill` ekledi.
- Son doğrulama (Runner ve Lead ayarlarıyla, Haiku): iki takım skill'i yükleniyor ve doğru bilgiyi veriyor (`# Classifying failures`, `p-2001`). Yerleşik `simplify` reddediliyor ("Skill execution blocked by permission rules") ve red kaydı düşüyor. Yerleşik skill'lerin isimleri listede görünmeye devam ediyor.

## Ortam bilgisi skill'e taşındı (2026-11-26)

2026-11-26 karşılaştırma turlarında hiçbir rol skill çağırmadı: aynı bilgi `e2e/web/README.md`'de ve `support.ts` yorumlarında da duruyordu. Sahip 1. yolu seçti. Mod tabloları (ödeme, kargo, satıcı), "Tracking: not available" kuralı, örnek veriler ve spec başına sıfırlama artık yalnızca `test-environment` skill'inde. README başlık biçimini ve lint kurallarını tutuyor; `support.ts` mod listelerini kod olarak tutuyor, açıklamaları kaldırıldı. Workspace'te `integrations/` klasörü olmadığı için skill'deki `integrations/*/server.ts` göndermeleri de çıkarıldı. Skill-kapalı turda bu bilgi gerçekten eksik.

## draft-ticket (2026-11-27)

Üçüncü skill, lead'in taslakları için. İçinde şunlar var: sahibin sınıflandırma tablosu (bug, gap, conflict, testability, env); `about` alanının kuralı (defect catalog kimliği, yoksa test case kimliği, hiç yapılmamış bir özellik için ticket anahtarı); hangi durumda taslak yazılmayacağı (test case'in kendisi yanlışsa, sınıf `unknown` ise, tahminse); her iddia için açılabilir kanıt. Lead'in brief'i, taslak yazmadan önce bu skill'i kullanmasını söylüyor. Etkisi bir sonraki gerçek turda `drafts` ve `precision` kontrolleriyle ölçülecek (Leantime #25 ve #26).
