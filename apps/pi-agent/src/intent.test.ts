import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { detectHumanHandoffIntent, detectHumanActionRequirement } from './intent.js';

const handoffLeadCases: Array<{ name: string; text: string; handoff: boolean }> = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/human_handoff_lead.json', import.meta.url), 'utf8'),
);

describe('detectHumanHandoffIntent', () => {
  it.each(handoffLeadCases)('detects multiline handoff intent for $name', ({ text, handoff }) => {
    expect(detectHumanHandoffIntent(text)).toBe(handoff);
  });

  describe('English handoff requests', () => {
    it('detects explicit requests to talk to human', () => {
      expect(detectHumanHandoffIntent('I want to talk to a human')).toBe(true);
      expect(detectHumanHandoffIntent('Please transfer me to an agent')).toBe(true);
      expect(detectHumanHandoffIntent('Can I speak with a real person?')).toBe(true);
      expect(detectHumanHandoffIntent('Connect me to live support')).toBe(true);
      expect(detectHumanHandoffIntent('I need a human agent now')).toBe(true);
      expect(detectHumanHandoffIntent('Human support please')).toBe(true);
      expect(detectHumanHandoffIntent('Real person please')).toBe(true);
    });

    it('detects standalone keywords and short commands', () => {
      expect(detectHumanHandoffIntent('human')).toBe(true);
      expect(detectHumanHandoffIntent('live agent')).toBe(true);
      expect(detectHumanHandoffIntent('human please')).toBe(true);
    });

    it('does NOT trigger on technical or product inquiries containing keywords', () => {
      expect(detectHumanHandoffIntent('How do I configure a human-in-the-loop workflow in Dify?')).toBe(false);
      expect(detectHumanHandoffIntent('We are testing human-eval benchmarks with our dataset')).toBe(false);
      expect(detectHumanHandoffIntent('Does Dify support RLHF or human feedback nodes?')).toBe(false);
      expect(detectHumanHandoffIntent('How to integrate Dify with our customer service system?')).toBe(false);
      expect(detectHumanHandoffIntent('Can we build a customer service bot with Dify?')).toBe(false);
      expect(detectHumanHandoffIntent('We need to evaluate automated customer service')).toBe(false);
      expect(detectHumanHandoffIntent('What are the differences between human vs AI agents?')).toBe(false);
    });
  });

  describe('Chinese handoff requests', () => {
    it('detects explicit requests for human agent', () => {
      expect(detectHumanHandoffIntent('转人工')).toBe(true);
      expect(detectHumanHandoffIntent('人工客服')).toBe(true);
      expect(detectHumanHandoffIntent('人工')).toBe(true);
      expect(detectHumanHandoffIntent('请帮我转人工服务')).toBe(true);
      expect(detectHumanHandoffIntent('需要真人客服协助一下')).toBe(true);
      expect(detectHumanHandoffIntent('呼叫人工客服')).toBe(true);
      expect(detectHumanHandoffIntent('你们有人工客服在吗？')).toBe(true);
      expect(detectHumanHandoffIntent('我要找人工')).toBe(true);
      expect(detectHumanHandoffIntent('转人工客服解决一下')).toBe(true);
    });

    it('does NOT trigger on technical inquiries with keywords', () => {
      expect(detectHumanHandoffIntent('请问工作流里如何配置人机协同节点？')).toBe(false);
      expect(detectHumanHandoffIntent('我们的业务需要人工审核流程，Dify怎么实现？')).toBe(false);
      expect(detectHumanHandoffIntent('想用 Dify 搭建一个智能客服机器人')).toBe(false);
      expect(detectHumanHandoffIntent('怎么把这个应用对接外部客服系统？')).toBe(false);
      expect(detectHumanHandoffIntent('是否有客服接口的 API 文档？')).toBe(false);
    });
  });

  describe('Japanese handoff requests', () => {
    it('detects Japanese operator requests', () => {
      expect(detectHumanHandoffIntent('オペレーターに繋いでください')).toBe(true);
      expect(detectHumanHandoffIntent('担当者と話したいです')).toBe(true);
      expect(detectHumanHandoffIntent('人間と話せますか？')).toBe(true);
      expect(detectHumanHandoffIntent('オペレーター')).toBe(true);
      expect(detectHumanHandoffIntent('有人のサポート窓口に相談したい')).toBe(true);
    });

    it('does NOT trigger on technical Japanese inquiries', () => {
      expect(detectHumanHandoffIntent('カスタマーサポートボットの作成方法を教えてください')).toBe(false);
      expect(detectHumanHandoffIntent('外部カスタマーサポートシステム連携について')).toBe(false);
    });
  });

  describe('messages that never ask for a person', () => {
    it.each([
      ['restating the reply footer', 'Your message says a human support engineer will respond, when?'],
      ['quoting our English reply footer', 'Thanks, that worked.\n\n> This reply was sent by Dify AI Agent. If this does not resolve your issue, reply \u201chuman\u201d. A human support engineer will respond as soon as possible.'],
      ['quoting our Chinese reply footer', '还是不行。\n\n此回复由 Dify AI Agent 发送。如果问题仍未解决，请回复\u201chuman\u201d。人工支持会在服务时间内尽快回复。'],
      ['Dify agent mode', 'Can I switch to agent mode in an existing chatflow?'],
      ['end users chatting with an agent app', 'When users chat with agent the answer is empty.'],
      ['human approval node', 'We need human approval in the workflow before sending the email.'],
      ['human input node', 'I want human input before the LLM node runs, is that possible?'],
      ['AI credit usage', 'Is this AI credit usage normal? 5000 credits gone in 3 minutes.'],
      ['machine translation feature', 'Is this machine translation feature available on the Team plan?'],
      ['workspace ownership transfer', 'The owner left the company. Can we transfer to someone else?'],
      ['avatar realism', 'The avatar in my app looks like a real person, can I change it?'],
      ['artificial intelligence output', '这是人工智能生成的回复吗？我的工作流输出不对'],
      ['adding an AI model to a workflow', '我想在工作流里接入人工智能模型，应该选哪个节点？'],
      ['a support bot the customer built', '我用 Dify 做了一个在线客服，嵌入网站后样式不对'],
      ['AI education discount', '你们有没有人工智能相关的教育优惠？'],
      ['integrating a helpdesk system', '怎么把聊天助手接入客服系统？'],
      ["the customer's own colleague", '社内の担当者と相談したいので、見積もりを送ってください。'],
      ["the customer's accounting contact", '経理の担当者に連絡したいので請求書を再発行してください。'],
      ['asking for Japanese (#5908)', '日本語でいいですか?'],
      ['asking whether Japanese is possible', '日本語で話せますか'],
      ['asking for an answer in Japanese', 'Can I speak to someone in Japanese?'],
      ['asking for a Japanese speaker', 'Can I talk to someone who speaks Japanese?'],
      ['routing output to a Human Input node', 'How do I forward the output to a Human Input node?'],
      ['handing a result to an approval step', 'How do I hand the result to a human approval step?'],
      ['human-like model output', 'We want human-like responses from the chatbot.'],
    ])('%s', (_name, text) => {
      expect(detectHumanHandoffIntent(text)).toBe(false);
    });
  });

  // The AI answers these itself (it says it is an AI, and the footer says how to reach a
  // person); only an explicit request hands the ticket to staff.
  describe('questions about who is answering, and lone vague words', () => {
    it.each([
      'Are you a human?', 'Is this a bot?', 'Are you a robot?', 'Am I talking to a real person?', 'Is this AI?',
      '是人工吗', '是不是人工？', '你们是人工服务吗', '是不是真人呢', '你是人工', '你是真人吗',
      'support', 'Support', 'support!', 'please support', 'I need support', 'agent',
      '客服', 'サポート', '有人在吗', '还有人吗？', '客服在吗', '客服请问怎么取消订阅？', '客服帮我看看这个报错',
    ])('%s', text => {
      expect(detectHumanHandoffIntent(text)).toBe(false);
    });
  });

  describe('explicit requests that must still reach a person', () => {
    it.each([
      ['connect me to a human', 'Please connect me to a human'],
      ['speak to someone', 'Can I speak to someone?'],
      ['transfer me to an operator', 'Can you transfer me to an operator?'],
      ['a Japanese-speaking staff member', '日本語のできる担当者に代わってください'],
      ['request at the end of a long report (#5675)', 'human。请技术支持核查一个新的模型响应异常：应用 fb11da57，会话 952d0be5。请核查各LLM节点实际请求。请人工协助定位。'],
      ['connect to a human agent in Chinese', '请帮我接入人工'],
      ['a human, with urgency', 'I need a human urgently.'],
      ['a human support engineer', 'I need a human support engineer.'],
      ['a real person, with a reason', 'I want a real person because this is not helping.'],
      ['let me speak to an agent', 'Please let me speak to an agent.'],
      ['let us speak with a representative', 'Could you let us speak with a representative?'],
      ['forward the ticket to a human', 'Can you forward my ticket to a human?'],
      ['asking whether a human is available', '有没有人工？'],
      ['asking for a real person to be available', '有没有真人客服'],
      ['summoning human support', '人工客服在哪'],
      ['escalation to a support engineer (#5518)', 'My Chatflow relies heavily on multiple Human Input nodes, so replacing them is not a practical workaround.\n\nCould you please escalate this issue to a human support engineer and let me know as soon as the fix has been deployed to Dify Cloud?'],
    ])('%s', (_name, text) => {
      expect(detectHumanHandoffIntent(text)).toBe(true);
    });
  });

  describe('Edge cases', () => {
    it('handles empty or blank input gracefully', () => {
      expect(detectHumanHandoffIntent('')).toBe(false);
      expect(detectHumanHandoffIntent('   ')).toBe(false);
      expect(detectHumanHandoffIntent(null as any)).toBe(false);
      expect(detectHumanHandoffIntent(undefined as any)).toBe(false);
    });
  });
});

describe('detectHumanActionRequirement', () => {
  it('detects explicit refund requests across languages', () => {
    expect(detectHumanActionRequirement('I want a refund for my subscription')).toEqual({ required: true, category: 'refund' });
    expect(detectHumanActionRequirement('Please cancel and refund')).toEqual({ required: true, category: 'refund' });
    expect(detectHumanActionRequirement('我想申请退款，扣款金额不对')).toEqual({ required: true, category: 'refund' });
    expect(detectHumanActionRequirement('誤って購入したので返金してください')).toEqual({ required: true, category: 'refund' });
  });

  it('detects credit compensation requests (like ticket #4760)', () => {
    expect(detectHumanActionRequirement('Can I get a credit compensation for the downtime?')).toEqual({ required: true, category: 'credit_restore' });
    expect(detectHumanActionRequirement('希望能人工补发一下扣掉的积分')).toEqual({ required: true, category: 'credit_restore' });
    expect(detectHumanActionRequirement('クレジット補填をお願いします')).toEqual({ required: true, category: 'credit_restore' });
  });

  it('does NOT trigger on ordinary technical questions', () => {
    expect(detectHumanActionRequirement('How to build an agent workflow in Dify?')).toEqual({ required: false });
    expect(detectHumanActionRequirement('')).toEqual({ required: false });
  });
});
