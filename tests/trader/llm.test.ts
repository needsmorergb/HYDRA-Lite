import { describe, expect, it } from 'vitest';
import { stripFences } from '../../src/trader/llm.js';

describe('stripFences', () => {
  it('unwraps a ```json fence and leaves plain JSON alone', () => {
    expect(stripFences('```json\n{"decisions":[]}\n```')).toBe('{"decisions":[]}');
    expect(stripFences('```\n{"a":1}\n```  ')).toBe('{"a":1}');
    expect(stripFences('{"a":1}')).toBe('{"a":1}');
  });
});
