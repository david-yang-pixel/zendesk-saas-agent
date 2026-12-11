import { describe, expect, it } from 'vitest';
import { conversationalReply, customerFooter, detectCustomerLanguage, finalOutputFixPrompt, replyReviewPrompt, validateReplyReview, writtenLanguage } from './reply-policy.js';

it('keeps mixed thank-you/questions in the investigation path', () => {
  for (const message of ['Thanks, but the error persists.', 'Thank you. Where is the workspace ID?', 'ありがとうございます。まだ動きません', '谢谢，如何退款？']) {
    expect(conversationalReply(message)).toBeUndefined();
  }
});
it('handles standalone greetings without treating a mixed question as a greeting', () => {
  expect(conversationalReply('Hello!')).toBe('Hello! How can we help you?');
  expect(conversationalReply('Hello! My workflow still fails.')).toBeUndefined();
});
it.each([
  ['¡Buenos días!', '¡Hola! ¿En qué podemos ayudarte?'],
  ['Hola, buenos días', '¡Hola! ¿En qué podemos ayudarte?'],
  ['Perfecto, muchas gracias.', '¡De nada!'],
  ['¿Podemos hablar en español?', 'Sí, podemos atenderte en español. ¿En qué podemos ayudarte?'],
  ['Por favor responde en español.', 'Sí, podemos atenderte en español. ¿En qué podemos ayudarte?'],
  ['Could you reply in Spanish, please?', 'Sí, podemos atenderte en español. ¿En qué podemos ayudarte?'],
])('answers the standalone Spanish conversation turn %s', (message, expected) => {
  expect(conversationalReply(message)).toBe(expected);
  expect(writtenLanguage(expected)).toBe('es');
});

it.each([
  'Hola, ¿por qué me cobraron dos veces?',
  'Gracias. ¿Dónde puedo descargar la factura?',
  'Please reply in Spanish. Why was I charged twice?',
  '¿Podemos hablar en español? Tengo una duda sobre el cobro.',
])('keeps the substantive Spanish support request %s in the investigation path', message => {
  expect(conversationalReply(message)).toBeUndefined();
  expect(detectCustomerLanguage(message)).toBe('es');
});

it('localizes the Spanish footer and keeps the supported handoff keyword', () => {
  const footer = customerFooter('es');
  expect(footer).toContain('Dify AI Agent envió esta respuesta');
  expect(footer).toContain('responde «human»');
  expect(footer).toContain('hora de Nueva York');
  expect(footer).toContain('21:00 a 6:00 (EDT');
  expect(footer).toContain('20:00 a 5:00 (EST');
});
it('fails closed on missing, rejected or unsupported review decisions', () => {
  expect(() => validateReplyReview('Evidence checked.', new Set())).toThrow(/decision is missing/);
  expect(() => validateReplyReview('{"approved":false}', new Set())).toThrow(/did not pass/);
  expect(() => validateReplyReview(JSON.stringify({ approved: true, claimMode: 'verified', answersLatestQuestion: true,
    requestsOnlyMissingDetails: true, usesApplicableEvidence: true }), new Set())).toThrow(/no reviewed business evidence/);
  expect(() => validateReplyReview(JSON.stringify({ approved: true, claimMode: 'qualified', answersLatestQuestion: true,
    requestsOnlyMissingDetails: true, usesApplicableEvidence: true, avoidsRepeatingAttempted: false }), new Set())).toThrow(/did not pass/);
  expect(() => validateReplyReview(JSON.stringify({ approved: true, claimMode: 'qualified', answersLatestQuestion: true,
    requestsOnlyMissingDetails: true, usesApplicableEvidence: true, providesActionableNextStep: false }), new Set())).toThrow(/did not pass/);
  expect(validateReplyReview(JSON.stringify({ approved: true, claimMode: 'qualified', answersLatestQuestion: true,
    requestsOnlyMissingDetails: true, usesApplicableEvidence: true, avoidsRepeatingAttempted: true, providesActionableNextStep: true }) + '\nSome note', new Set())).toBe('Some note');
  expect(validateReplyReview(
    '\nCONVERSATION_ONLY\nCONVERSATION_ONLY\n\n' + JSON.stringify({
      approved: true, claimMode: 'conversation', answersLatestQuestion: true,
      requestsOnlyMissingDetails: true, usesApplicableEvidence: true, claimEvidence: [],
    }) + '\nReviewed form-only contact message.',
    new Set(),
  )).toBe('Reviewed form-only contact message.');
  expect(() => validateReplyReview('CONVERSATION_ONLY\nNo review JSON here.', new Set())).toThrow(/decision is missing/);
});
it('keeps uncited ticket facts of a conversation review as notes instead of blocking the reply', () => {
  // Production review for form-only ticket #6007: a ticket fact listed without observation IDs.
  const fact = 'The ticket contains only name, company, email and workspace ID, with no stated issue (customer message 2026-12-11T04:41:34Z)';
  const review = (observationIds: string[]) => JSON.stringify({
    approved: true, claimMode: 'conversation', answersLatestQuestion: true, requestsOnlyMissingDetails: true,
    usesApplicableEvidence: true, claimEvidence: [{ claim: fact, observationIds }],
  }) + '\nI ran no business reads.';
  expect(validateReplyReview(review([]), new Set())).toBe(`${fact}\nI ran no business reads.`);
  expect(() => validateReplyReview(review(['call-1']), new Set(['call-1']))).toThrow(/evidence-backed claims require verified review/);
});
it('reviews mentions as an operator answer plus English draft and public replies in the Worker-chosen language', () => {
  const mention = replyReviewPrompt('No reads', false);
  expect(mention).toContain('=== OPERATOR ANSWER ===');
  expect(mention).toContain('English customer-sendable draft');
  expect(replyReviewPrompt('No reads', true, 'ja')).toContain('The CUSTOMER REPLY must be written in Japanese.');
  expect(replyReviewPrompt('No reads', true)).not.toContain('OPERATOR ANSWER');
  expect(replyReviewPrompt('No reads', true, 'es')).toContain('The CUSTOMER REPLY must be written in Spanish.');
  expect(replyReviewPrompt('No reads', false, 'es')).toContain('English customer-sendable draft');
});
it('tells the reviewer to state documented rules plainly and keep one uncertainty sentence at most', () => {
  const prompt = replyReviewPrompt('No reads', true);
  expect(prompt).toContain('applicable current authoritative page');
  expect(prompt).toContain('at most one short sentence');
  expect(prompt).toContain('For a self-hosted case');
});
it('asks for a fix of only the observed output problems', () => {
  const prompt = finalOutputFixPrompt(['The CUSTOMER REPLY is not written in Japanese.']);
  expect(prompt).toContain('- The CUSTOMER REPLY is not written in Japanese.');
  expect(prompt).toContain('review JSON line, changed only where a problem above concerns it,');
});

describe('detectCustomerLanguage', () => {
  it('uses the script of the latest customer words', () => {
    expect(detectCustomerLanguage('api一直失敗 到底是怎樣？')).toBe('zh');
    expect(detectCustomerLanguage('javascript function 无法执行了， 返回500\nGot error code: -500, message: internal error')).toBe('zh');
    expect(detectCustomerLanguage('ワークフローが途中で止まってしまいます。')).toBe('ja');
    expect(detectCustomerLanguage('Hi, this is 森川 真菜. Our workflow stopped running after the upgrade.')).toBe('en');
  });

  it('ignores English chat-widget boilerplate around a Japanese message', () => {
    const message = [
      'Hi there. How can I help you today?',
      'Name: 森川 真菜',
      'Email: user@example.com',
      'クレジットが更新されていません。確認していただけますか？',
      'Connecting you with someone now.',
    ].join('\n');
    expect(detectCustomerLanguage(message)).toBe('ja');
  });

  it('honours an explicit language request', () => {
    expect(detectCustomerLanguage('日本語で話せますか')).toBe('ja');
    expect(detectCustomerLanguage('Can you reply in Chinese? 我看不太懂')).toBe('zh');
    expect(detectCustomerLanguage('请 reply in English please')).toBe('en');
    expect(detectCustomerLanguage('Can you help me? Please reply in Spanish.')).toBe('es');
    expect(detectCustomerLanguage('I prefer to keep using this plan. ¿Me pueden responder en español?')).toBe('es');
    expect(detectCustomerLanguage('Necesito ayuda con mi factura. Please reply in English.')).toBe('en');
    expect(detectCustomerLanguage('The documentation in Spanish has a broken link.')).toBe('en');
  });

  it('detects Spanish without accents and ignores pasted technical lines', () => {
    expect(detectCustomerLanguage('Name: Test\nEmail: test@example.invalid\nError: request timed out\nPor que me cobraron dos veces por la suscripcion?')).toBe('es');
    expect(detectCustomerLanguage('Hello! José reported a billing problem with the Café plan.')).toBe('en');
  });

  it('falls back to the latest customer turn when the current message has no language signal', () => {
    const table = 'Invoice\tAmount\tDate\nINV-1\t$59\t2026-09-01';
    const context = [
      'Customer [2026-09-01]:\n我们的发票金额不对',
      'Support [2026-09-02]:\nCould you share the invoice?',
      'Customer [2026-09-03]:\nPlease see the invoice list below, the amount looks wrong.',
    ].join('\n\n');
    expect(detectCustomerLanguage(table, context)).toBe('en');
    expect(detectCustomerLanguage('https://cloud.dify.ai/app/123', 'Customer [2026-09-01]:\nアプリが開けません')).toBe('ja');
    expect(detectCustomerLanguage('[Attachment: receipt.pdf]', 'Customer [t1]:\n¿Me pueden enviar la factura?\n\nSupport [t2]:\nCould you attach the receipt?')).toBe('es');
    expect(detectCustomerLanguage('', 'Customer [t1]:\nPlease reply in Spanish.')).toBe('es');
    expect(detectCustomerLanguage('', '')).toBe('en');
  });
});

describe('writtenLanguage', () => {
  it('classifies a generated reply by its script', () => {
    expect(writtenLanguage('お問い合わせありがとうございます。教育プランのクレジットは200です。')).toBe('ja');
    expect(writtenLanguage('您好，教育版的 AI 积分是一次性 200 点，不会按月刷新。')).toBe('zh');
    expect(writtenLanguage('Hello! See https://docs.dify.ai/ja/cloud for details.')).toBe('en');
    expect(writtenLanguage('Puedes descargar tu factura en el portal de facturación.')).toBe('es');
    expect(writtenLanguage('El cobro aparece dos veces en tu cuenta.')).toBe('es');
    expect(writtenLanguage('Check the billing tab for details. José can help.')).toBe('en');
  });
});

// These no longer hand off, so the first reply must say plainly that an AI is answering.
it.each([
  ['Are you a human?', 'en'], ['Is this a bot?', 'en'], ['Am I talking to a real person?', 'en'], ['support', 'en'], ['agent', 'en'],
  ['是人工吗', 'zh'], ['你是真人吗？', 'zh'], ['你们是人工服务吗', 'zh'], ['有人在吗', 'zh'], ['客服', 'zh'],
  ['人間ですか？', 'ja'], ['サポート', 'ja'],
])('answers the standalone question about who is replying %s as the AI assistant', (message, language) => {
  const reply = conversationalReply(message);
  expect(reply).toContain('AI');
  expect(writtenLanguage(reply!)).toBe(language);
});

it.each(['Are you a human? My workflow fails.', '是人工吗？我的应用报错了', 'support for webhooks'])(
  'keeps the identity question with a real request %s in the investigation path', message => {
    expect(conversationalReply(message)).toBeUndefined();
  });
