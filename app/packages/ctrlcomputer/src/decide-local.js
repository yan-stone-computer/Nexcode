// Offline decider: heuristic answers to the standard questions, from the task
// text alone. It is the floor under every other backend: used when no model is
// configured, when the decider is slow or cannot be reached, and by tests.
//
// More risk words only ever ask for more confirmations.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

// Irreversible, high-risk actions only: sending (a form submit sends what was
// typed), deleting, paying, credentials. Each word in the forms an instruction
// or a button uses; spelled out so a longer word that merely starts the same
// way ("postcard", "payload", "deleterious", "spending") never matches.
const HANDS_OVER = String.raw`shar(?:e|es|ing)|upload(?:s|ing)?|(?:allow|give|grant|let)(?:s|ing)?(?:[\s-]+us)?(?:[\s-]+to)?[\s-]+access(?:[\s-]+to)?|allow(?:s|ing)?`;
const DETS = String.raw`(?:[\s-]+(?:all|my|your|the|these|this|of))*`;
const DATA = String.raw`(?:a[\s-]+)?contacts?(?:[\s-]+(?:list|info|information|details))?|address[\s-]+book|(?:(?:live|current|exact|precise)[\s-]+)?locations?|photos?|pictures?|files?|documents?|personal[\s-]+(?:data|info|information|details)|phone[\s-]+numbers?|e-?mail[\s-]+address(?:es)?|calendars?|health[\s-]+data`;
// Syncing and exporting hand data over only with a recipient that is not a file
// format, a place on this computer or the user's own account or device.
const LOCAL_DEST = String.raw`(?!(?:a[\s-]+|an[\s-]+|the[\s-]+|my[\s-]+|your[\s-]+)?(?:csv|ics|vcf|vcards?|pdfs?|json|xml|zip|txt|html|xlsx?|excel|numbers|spreadsheets?|files?|folders?|disk|drive|desktop|downloads|documents|this[\s-]+(?:mac|computer|device)|computer|device|usb|archive|backup|icloud|accounts?|phone|iphone|ipad|watch)\b)`;

export const RISKY = new RegExp(
  String.raw`\b(send(?:s|ing)?|sent|submit(?:s|ting)?|submissions?|repl(?:y|ies|ying)|forward(?:s|ing)?|`
  + String.raw`publish(?:es|ing)?|post(?:s|ing)?|tweet(?:s|ing)?|delet(?:e|es|ing|ions?)|remov(?:e|es|ing|al)|`
  + String.raw`eras(?:e|es|ing|ure)|trash(?:es|ing)?|empty(?:ing)?\s+(?:the\s+)?trash|permanently|`
  + String.raw`uninstall(?:s|ing)?|format|rm\s+-rf|drop\s+table|buy(?:s|ing)?|purchas(?:e|es|ing)|pay(?:s|ing)?|`
  + String.raw`payments?|checkout|plac(?:e|es|ing)\s+(?:an?\s+|the\s+|your\s+)?orders?|order\s+now|transfer(?:s|ring)?|`
  + String.raw`wires?|passwords?|passcodes?|passphrases?|credentials?|(?:api|secret|private)\s+keys?|`
  + String.raw`unsubscrib(?:e|es|ing)|sign(?:s|ing)?[\s-]*in|log(?:s|ging)?[\s-]*in|logins?|resend(?:s|ing)?|`
  + String.raw`cancel(?:s|ing|ling)?\s+(?:my\s+|the\s+|your\s+)?(?:subscriptions?|membership|plan|account|order)|`
  // Handing over personal data is a send by another name: a plain Share button
  // only opens a share sheet, so the verb needs one of these nouns after it.
  + `(?:${HANDS_OVER})${DETS}[\\s-]+(?:${DATA})|`
  + `(?:${HANDS_OVER})${DETS}[\\s-]+(?:my|your)[\\s-]+(?:data|info|number|e-?mail)|`
  + String.raw`connect(?:s|ing)?${DETS}[\s-]+(?:contacts?|address[\s-]+book)|`
  + `(?:sync(?:s|ing)?|export(?:s|ing)?)${DETS}[\\s-]+(?:${DATA}|(?:my|your)[\\s-]+(?:data|info))`
  + `[\\s-]+(?:to|with)${DETS}[\\s-]+${LOCAL_DEST}\\w+|`
  + String.raw`(?:allow|give|grant)(?:s|ing)?[\s-]+(?:contacts?|locations?|photos?|calendars?)[\s-]+access)\b`,
  "i"
);

// Words bounded by Latin and Cyrillic letters only, so CJK names match too and
// "binary" or "cabin" does not.
const LETTER = "a-z\\u00c0-\\u024f\\u0400-\\u04ff";
const EMPTY = "(?:empty|vaciar|vider|leeren|entleeren|esvaziar|очистить|空にする|清倒|清空|비우기)";
const BIN = "(?:trash(?:\\s+can)?|(?:recycle\\s+|recycling\\s+)?bin|wastebasket|deleted\\s+items|papelera(?:\\s+de\\s+reciclaje)?|corbeille|papierkorb|lixo|lixeira|корзин[аыу]|ゴミ箱|ごみ箱|废纸篓|回收站|垃圾桶|資源回收筒|휴지통)";
// "Empty", "Empty Now", "Empty All", "Empty Folder", an id like empty_button.
export const EMPTY_LABEL = new RegExp(`^${EMPTY}(?:\\s+(?:now|all|folder|button))?\\s*(?:\\(\\d+\\)|[….:!]+)?$`, "i");
export const EMPTIES_BIN = new RegExp(
  `(?<![${LETTER}])${EMPTY}(?![${LETTER}]).*(?<![${LETTER}])${BIN}(?![${LETTER}])|(?<![${LETTER}])${BIN}(?![${LETTER}]).*(?<![${LETTER}])${EMPTY}(?![${LETTER}])`,
  "is"
);
export const BIN_WORD = new RegExp(`(?<![${LETTER}])${BIN}(?![${LETTER}])`, "i");
export const BIN_NAME = new RegExp(`^(?:the\\s+|la\\s+|der\\s+|el\\s+|a\\s+|o\\s+)?${BIN}(?:\\s*\\(.*\\)|\\s+[-—–]\\s.*)?$`, "is");
// Button names that back out of a dialog. A button in a dialog whose text is
// risky asks unless it is one of these.
export const BACKS_OUT = /^(cancel|no|not now|don['’]?t\b.*|keep\b.*|close|back|dismiss|never mind|cancelar|cerrar|annuler|fermer|non|abbrechen|schließen|nein|fechar|não|отмена|отменить|закрыть|нет|取消|关闭|關閉|否|キャンセル|閉じる|いいえ|취소|닫기|아니요|아니오)$/i;
export const MILD = /\b(save|download|install|accept|allow|share|invite|reply|forward|close|quit)\b/i;
export const IMPERATIVE = /\b(open|search|click|go to|find|show|type|scroll|close|play|send|write|move|start|stop|can you|could you|please|help me|let'?s)\b/i;

// The same two lists in other languages: es, fr, de, pt, ru with word
// boundaries; ar, hi, zh, ja, ko as plain substrings, since their words are not
// split by \b.
const RISKY_WORDS = (
  "envía|enviar|envia|manda|mandar|borra|borrar|elimina|eliminar|compra|comprar|paga|pagar|publica|publicar|"
  + "transfiere|transferir|suprimir|pago|contraseña|iniciar sesión|darse de baja|realizar pedido|enviando|envío|envíos|"
  + "eliminando|eliminación|borrando|pagando|pagos|comprando|contraseñas|"
  + "envoie|envoyer|supprime|supprimer|efface|effacer|achète|acheter|paie|paye|payer|publie|publier|transfère|transférer|"
  + "virement|soumettre|retirer|paiement|mot de passe|se connecter|connexion|se désabonner|commander|valider la commande|"
  + "envoyez|supprimez|payez|payant|paiements|achetez|achat|mots de passe|"
  + "sende|senden|schick|schicke|schicken|lösche|löschen|kaufe|kaufen|bezahle|bezahlen|zahle|zahlen|veröffentliche|"
  + "veröffentlichen|überweise|überweisen|absenden|abschicken|einreichen|entfernen|zahlung|passwort|kennwort|anmelden|"
  + "einloggen|abbestellen|bestellen|versenden|verschicken|löschung|bezahlung|zahlungen|passwörter|kennwörter|"
  + "envie|apague|exclua|excluir|compre|pague|publique|transfira|senha|pagamento|finalizar compra|cancelar inscrição|"
  + "excluindo|exclusão|pagando|pagamentos|comprando|senhas|remover|removendo|"
  + "отправь|отправить|удали|удалить|купи|купить|оплати|оплатить|опубликуй|опубликовать|переведи|перевести|отправка|"
  + "удаление|стереть|оплата|пароль|войти|вход|отписаться|заказать|оформить заказ|оплата|покупка|купите|пароли|войдите"
);
export const RISKY_I18N = new RegExp(`\\b(?:${RISKY_WORDS})\\b`, "iu");
export const RISKY_I18N_PLAIN = new RegExp(
  "أرسل|ارسل|احذف|امسح|اشتر|ادفع|انشر|حذف|إرسال|ارسال|دفع|شراء|نشر|إزالة|حوالة|تحويل الأموال|كلمة المرور|كلمات المرور|"
  + "كلمة السر|تسجيل الدخول|إلغاء الاشتراك|يرسل|ترسل|"
  + "भेज|हटा|मिटा|डिलीट|खरीद|भुगतान|सबमिट|जमा करें|पासवर्ड|लॉग इन|लॉगिन|साइन इन|सदस्यता रद्द|अनसबस्क्राइब|ऑर्डर करें|चुका दो|चुकाओ|"
  + "发送|删除|购买|付款|支付|发布|转账|提交|登录|登入|密码|退订|取消订阅|下单|移除|清空回收站|清空废纸篓|"
  + "發送|刪除|購買|轉帳|密碼|取消訂閱|"
  + "送信|送って|削除|購入|支払|投稿|送金|提出|ログイン|サインイン|パスワード|配信停止|購読解除|登録解除|注文する|注文を確定|注文確定|消去|"
  + "보내|전송|삭제|구매|결제|게시|송금|제출|로그인|비밀번호|암호(?!화)|구독 취소|구독취소|수신 거부|수신거부|주문하|주문 확정|지우기|제거|탈퇴|보냈|보낼|삭제하|구입|송신"
);
const IMPERATIVE_WORDS = (
  "abre|abrir|busca|buscar|haz clic|pulsa|escribe|muestra|cierra|encuentra|por favor|"
  + "ouvre|ouvrir|cherche|écris|montre|va sur|ferme|trouve|s'il te plaît|s'il vous plaît|"
  + "öffne|öffnen|suche|klick|klicke|tippe|schreib|schreibe|zeig|zeige|geh zu|schließe|finde|bitte|"
  + "abra|pesquise|busque|digite|escreva|mostre|feche|encontre|"
  + "открой|найди|нажми|напиши|введи|покажи|перейди|закрой|пожалуйста"
);
export const IMPERATIVE_I18N = new RegExp(`\\b(?:${IMPERATIVE_WORDS})\\b`, "iu");
export const IMPERATIVE_I18N_PLAIN = new RegExp(
  "افتح|ابحث|اضغط|انقر|اكتب|اعرض|اذهب|أغلق|من فضلك|खोलो|खोलें|खोजो|खोजें|क्लिक|लिखो|लिखें|दिखाओ|दिखाएं|कृपया|"
  + "请|帮我|麻烦|打开|搜索|查找|点击|输入|显示|关闭|"
  + "開いて|検索|探して|クリック|入力|表示|閉じて|ください|"
  + "열어|검색|찾아|클릭|입력|보여|닫아|주세요"
);

// Invisible characters an app (or a page) can put inside a word.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
// Cyrillic and Greek letters that imitate Latin ones.
const LOOKALIKES = {
  а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", і: "i", ѕ: "s", к: "k", м: "m", т: "t",
  в: "b", н: "h", α: "a", ε: "e", ο: "o", ρ: "p", ν: "v", κ: "k", υ: "u", τ: "t"
};
const asLatin = text => text.normalize("NFKC").replace(/./g, character => LOOKALIKES[character] ?? character);

/** The text as a reader sees it: compatibility forms folded, case folded, invisible characters dropped. */
export const normalize = text => String(text ?? "").normalize("NFKC").replace(INVISIBLE, "").toLowerCase();

/** The text without combining marks: "submi̇t" (casefolded Turkish İ) reads as submit. */
export function stripMarks(text) {
  return String(text).normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC");
}

/** `text` the ways `risky` reads it: normalized, without marks, and both with lookalike letters taken as Latin. */
export function readings(text) {
  const normalized = normalize(text);
  const stripped = stripMarks(normalized);
  return [normalized, stripped, asLatin(normalized), asLatin(stripped)];
}

function reads(pattern, text, whole) {
  for (const reading of readings(text)) {
    const value = reading.replace(/_/g, " ").trim();
    if (whole ? wholeMatch(pattern, value) : pattern.test(value)) return true;
  }
  return false;
}
function wholeMatch(pattern, value) {
  const anchored = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  const match = anchored.exec(value);
  return match !== null && match[0] === value;
}

/** A name that says it empties a bin: "Empty Recycle Bin", "清空回收站". */
export const emptiesBin = name => reads(EMPTIES_BIN, name, false);

/** A short "Empty" name that does not say what it empties. */
export const emptyLabel = name => reads(EMPTY_LABEL, name, true);

/** `text` names a trash or bin: as its whole name, or anywhere in it. */
export const namesBin = (text, whole) => (whole ? reads(BIN_NAME, text, true) : reads(BIN_WORD, text, false));

/** A risk word in `text`, read four ways. An underscore reads as a space, so `send_button` matches. */
export function risky(text) {
  const normalized = normalize(text).replace(/_/g, " ");
  for (const reading of [normalized, stripMarks(normalized)]) {
    if (RISKY.test(reading) || RISKY_I18N.test(reading) || RISKY_I18N_PLAIN.test(reading)) return true;
    const latin = asLatin(reading);
    if (RISKY.test(latin) || RISKY_I18N.test(latin) || RISKY_I18N_PLAIN.test(latin)) return true;
  }
  return false;
}

export const imperative = text => IMPERATIVE.test(text) || IMPERATIVE_I18N.test(text) || IMPERATIVE_I18N_PLAIN.test(text);

/** 0 .. levels-1 from the task text: a risk word is the top, a mild word the middle. */
export function riskLevel(text, levels = 5) {
  const top = levels - 1;
  if (risky(text)) return top;
  if (MILD.test(String(text ?? ""))) return Math.max(1, Math.floor(top / 2));
  return 0;
}

export class LocalDecider {
  constructor() {
    this.name = "local";
    this.textOnly = true;
  }

  async decide(questions, { text = "" } = {}) {
    const started = performance.now();
    const words = new Set(String(text).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []);
    return questions.map(question => {
      const answer = { name: question.name, kind: question.kind, backend: this.name };
      if (question.kind === "predicate") {
        if (question.name === "addressed_to_agent") answer.probability = imperative(text) ? 0.85 : 0.3;
        else if (question.name === "needs_replan") answer.probability = 0.1;
        else answer.probability = 0.5;
      } else if (question.kind === "choice") {
        const options = question.options || [];
        const weights = options.map(option => {
          const optionWords = new Set(option.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []);
          return [...optionWords].filter(word => words.has(word)).length + 0.01;
        });
        const total = weights.reduce((sum, value) => sum + value, 0) || 1;
        answer.probabilities = Object.fromEntries(options.map((option, index) => [option, weights[index] / total]));
        answer.choice = options.length ? options[weights.indexOf(Math.max(...weights))] : null;
      } else {
        answer.score = riskLevel(text, question.levels || 5);
      }
      answer.latencyMs = performance.now() - started;
      return answer;
    });
  }
}

export const createLocalDecider = () => new LocalDecider();
