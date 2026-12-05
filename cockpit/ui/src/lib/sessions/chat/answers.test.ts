import { describe, expect, it } from 'vitest';
import type { PendingRequest } from '../chat-types';
import { allowAlways, allowOnce, allowSession, answerQuestions, approvePlan, deny, keepPlanning } from './answers';

const suggestions = [
  { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ping' }], behavior: 'allow', destination: 'localSettings' },
  { type: 'addDirectories', directories: ['C:/x'], destination: 'userSettings' },
];
const req: PendingRequest = { requestId: 'r', kind: 'permission', toolUseId: 't', toolName: 'Bash', input: { command: 'ping' }, suggestions };

describe('answers', () => {
  it('allowOnce passes the input back and grants nothing more', () => {
    expect(allowOnce(req)).toEqual({ behavior: 'allow', updatedInput: { command: 'ping' } });
  });

  it('allowSession rewrites every suggestion destination to session', () => {
    expect(allowSession(req)).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ping' },
      updatedPermissions: suggestions.map((s) => ({ ...s, destination: 'session' })),
    });
    expect(suggestions[0].destination).toBe('localSettings');
  });

  it('allowAlways keeps each suggestion its own destination', () => {
    expect(allowAlways(req)).toMatchObject({ behavior: 'allow', updatedPermissions: suggestions });
  });

  it('deny carries the note, or says the operator denied it', () => {
    expect(deny(req)).toEqual({ behavior: 'deny', message: 'The operator denied this.' });
    expect(deny(req, '')).toEqual({ behavior: 'deny', message: 'The operator denied this.' });
    expect(deny(req, 'use pwsh')).toEqual({ behavior: 'deny', message: 'use pwsh' });
    expect(keepPlanning(req, 'add tests')).toEqual({ behavior: 'deny', message: 'add tests' });
  });

  it('answerQuestions sends the questions and the answers', () => {
    const questions = [{ question: 'Which?' }];
    const asked: PendingRequest = { requestId: 'q', kind: 'question', toolUseId: 't', questions };
    expect(answerQuestions(asked, { 'Which?': 'A' })).toEqual({ behavior: 'allow', updatedInput: { questions, answers: { 'Which?': 'A' } } });
  });

  it('approvePlan allows the plan and sets the mode with the same answer', () => {
    expect(approvePlan(req, 'auto')).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ping' },
      updatedPermissions: [{ type: 'setMode', mode: 'auto', destination: 'session' }],
    });
  });
});
