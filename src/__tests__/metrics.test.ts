import { describe, expect, test } from '@jest/globals';

import {
    AggregateMethodMethod,
    ComputeMetricRequest,
    EventName,
    MetricsApi,
    MetricViewType,
    Segment,
    TimeRangePreset,
} from '../index';

describe('metrics API', () => {
    test('generated request types accept a union-heavy request', () => {
        const inline: Segment = { filter: { user: [{ field: 'user_email', op: 'contains', value: 'a@b.c' }] } };
        const saved: Segment = { id: 'seg1' };
        const req: ComputeMetricRequest = {
            measures: [
                {
                    label: 'Rage',
                    count: { of: { event: EventName.RageClick }, aggregate: { method: AggregateMethodMethod.Sessions } },
                },
                { formula: { expression: 'A / 2' } },
            ],
            time_range: { preset: TimeRangePreset.Past90Days },
            view: { type: MetricViewType.Number },
            segments: [inline, saved],
        };
        expect(req.measures).toHaveLength(2);
    });

    test('exposes a MetricsApi class', () => {
        expect(typeof new MetricsApi({ apiKey: 'k' }).computeMetric).toBe('function');
    });
});
