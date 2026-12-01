import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { RawIssue } from '../../app/components/SmartAlerts/api';
import { makeIssue } from '../../app/components/SmartAlerts/factories';
import IssuesStore from '../../app/mstore/issuesStore';

const mockSetIssueCritical = jest.fn<any>(() => Promise.resolve());
const mockCreateDefinition = jest.fn<any>();

jest.mock('../../app/components/SmartAlerts/api', () => ({
  setIssueCritical: (...args: any[]) => mockSetIssueCritical(...args),
  createCriticalDefinition: (...args: any[]) => mockCreateDefinition(...args),
  listCriticalDefinitions: () => new Promise(() => {}),
}));

const flush = () => new Promise((r) => setTimeout(r, 0));
jest.mock('../../app/components/DataManagement/Segments/api', () => ({}));
jest.mock('../../app/components/SmartAlerts/segments/segmentUtils', () => ({
  summarize: () => '',
}));
jest.mock('@/ui/overlays/toast', () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));
jest.mock('../../app/mstore', () => ({
  filterStore: { filters: {} },
  searchStore: {},
  userStore: { account: { id: 7, name: 'Me' } },
}));

const ME = 7;
const TEAMMATE = 9;

const raw = (id: string, over: Partial<RawIssue>): RawIssue => ({
  issueId: id,
  issueName: id,
  impact: 10,
  critical: false,
  hidden: false,
  impactedSessions: 1,
  count: 1,
  firstSeen: 0,
  lastSeen: 0,
  issueLabels: [],
  journeyLabels: [],
  segmentIds: [],
  ...over,
});

describe('issuesStore critical state (server resolves `critical` per caller)', () => {
  let store: IssuesStore;

  beforeEach(() => {
    mockSetIssueCritical.mockClear();
    store = new IssuesStore();
    store.projectId = '1';
    store.criticalRules = [
      { id: 1, description: 'checkout fails', createdBy: 'Taha', mine: false },
      { id: 2, description: 'login fails', createdBy: 'Me', mine: true },
    ];
    store.issues = [
      // my own verdict: nothing else flags it, yet it is critical for me
      raw('own', { critical: true }),
      raw('myRule', {
        critical: true,
        criticalBy: [{ definitionId: 2, userId: ME }],
      }),
      raw('team', {
        critical: true,
        criticalBy: [{ definitionId: 1, userId: TEAMMATE }],
      }),
      // a teammate's rule flags it, but I said not critical
      raw('mutedTeam', {
        critical: false,
        criticalBy: [{ definitionId: 1, userId: TEAMMATE }],
      }),
      raw('mutedLabel', {
        critical: false,
        issueLabels: [{ name: 'Critical', ratio: 100 }],
      }),
      raw('agent', {
        critical: true,
        issueLabels: [{ name: 'Critical', ratio: 100 }],
      }),
      raw('plain', {}),
    ].map(makeIssue);
  });

  it('reads my own mark as mine after a reload', () => {
    expect(store.critState('own')).toBe('mine');
    expect(store.matchedRules('own').map((r) => r.mine)).toEqual([true]);
  });

  it('reads a match of my description as mine', () => {
    expect(store.critState('myRule')).toBe('mine');
  });

  it("reads a teammate's or the agent's flag as team", () => {
    expect(store.critState('team')).toBe('team');
    expect(store.critState('agent')).toBe('team');
    expect(store.matchedRules('team')[0].createdBy).toBe('Taha');
  });

  it('keeps a muted flag as dismissed after a reload', () => {
    expect(store.critState('mutedTeam')).toBe('dismissed');
    expect(store.critState('mutedLabel')).toBe('dismissed');
    expect(store.matchedRules('mutedTeam')).toEqual([]);
    expect(store.rulesFor('mutedTeam')[0].createdBy).toBe('Taha');
  });

  it('leaves an unflagged issue as none', () => {
    expect(store.critState('plain')).toBe('none');
  });

  it('mutes and restores a team flag the same way a reload would show it', () => {
    store.setNotCriticalForMe('team', [], 'not for me');
    expect(store.critState('team')).toBe('dismissed');
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'team',
      false,
      [],
      'not for me',
    );

    store.restoreCritical('team');
    expect(store.critState('team')).toBe('team');
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'team',
      true,
      [],
      '',
    );
  });

  it('keeps undo after muting my own mark, and reads none after a reload', () => {
    store.setNotCriticalForMe('own');
    expect(store.critState('own')).toBe('dismissed');
    expect(store.rulesFor('own').map((r) => r.mine)).toEqual([true]);

    store.restoreCritical('own');
    expect(store.critState('own')).toBe('mine');

    store.setNotCriticalForMe('own');
    store.notCritical = {};
    expect(store.critState('own')).toBe('none');
  });

  it('saves my verdict only once the description exists', async () => {
    mockCreateDefinition.mockResolvedValueOnce({ id: 5 });
    store.addCriticalRule('payment fails', 'plain');
    expect(store.critState('plain')).toBe('mine');
    expect(mockSetIssueCritical).not.toHaveBeenCalled();

    await flush();
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'plain',
      true,
      [],
      'payment fails',
    );
    expect(store.criticalBy.plain).toEqual([5]);

    store.setNotCriticalForMe('plain');
    expect(store.critState('plain')).toBe('dismissed');
  });

  it('saves the mark to the original project after a project switch', async () => {
    mockCreateDefinition.mockResolvedValueOnce({ id: 5 });
    store.addCriticalRule('payment fails', 'plain');
    store.projectId = '2';

    await flush();
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'plain',
      true,
      [],
      'payment fails',
    );
  });

  it('does not undo a mute made while the description was saving', async () => {
    mockCreateDefinition.mockResolvedValueOnce({ id: 5 });
    store.addCriticalRule('payment fails', 'plain');
    store.setNotCriticalForMe('plain');
    store.projectId = '2';
    store.notCritical = {};

    await flush();
    expect(mockSetIssueCritical).toHaveBeenCalledTimes(1);
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'plain',
      false,
      [],
      '',
    );
  });

  it('an older failed save does not cancel a newer one', async () => {
    let failFirst: (e: Error) => void = () => {};
    let saveSecond: (v: unknown) => void = () => {};
    mockCreateDefinition
      .mockImplementationOnce(
        () => new Promise((_, reject) => (failFirst = reject)),
      )
      .mockImplementationOnce(() => new Promise((res) => (saveSecond = res)));
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValueOnce(1000);
    store.addCriticalRule('payment fails', 'plain');
    now.mockReturnValueOnce(2000);
    store.addCriticalRule('checkout blank', 'plain');
    now.mockRestore();

    failFirst(new Error('500'));
    await flush();
    saveSecond({ id: 6 });
    await flush();
    expect(mockSetIssueCritical).toHaveBeenCalledTimes(1);
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'plain',
      true,
      [],
      'checkout blank',
    );
  });

  it('a failed save does not undo a restore made meanwhile', async () => {
    let fail: (e: Error) => void = () => {};
    mockCreateDefinition.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)),
    );
    store.addCriticalRule('payment fails', 'plain');
    store.setNotCriticalForMe('plain');
    store.restoreCritical('plain');

    fail(new Error('500'));
    await flush();
    expect(mockSetIssueCritical).toHaveBeenLastCalledWith(
      '1',
      'plain',
      true,
      [],
      '',
    );
    expect(store.critState('plain')).toBe('mine');
  });

  it('a failed save does not bring back a mute a newer save cleared', async () => {
    let failFirst: (e: Error) => void = () => {};
    mockCreateDefinition
      .mockImplementationOnce(
        () => new Promise((_, reject) => (failFirst = reject)),
      )
      .mockImplementationOnce(() => new Promise(() => {}));
    store.setNotCriticalForMe('team');
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValueOnce(1000);
    store.addCriticalRule('payment fails', 'team');
    now.mockReturnValueOnce(2000);
    store.addCriticalRule('checkout blank', 'team');
    now.mockRestore();

    failFirst(new Error('500'));
    await flush();
    expect(store.critState('team')).toBe('mine');
  });

  it('sends nothing when the description fails to save', async () => {
    mockCreateDefinition.mockRejectedValueOnce(new Error('500'));
    store.addCriticalRule('payment fails', 'plain');
    expect(store.critState('plain')).toBe('mine');

    await flush();
    expect(mockSetIssueCritical).not.toHaveBeenCalled();
    expect(store.critState('plain')).toBe('none');
  });
});
