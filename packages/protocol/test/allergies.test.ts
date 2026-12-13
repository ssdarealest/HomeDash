import { describe, expect, it } from 'vitest';
import { MedicalAllergyCreateSchema } from '../src/health';

const input = { memberId: '11111111-1111-4111-a111-111111111111', allergen: 'Peanuts' };

describe('persistable allergy text', () => {
  it('preserves existing defaults, Unicode text and limits', () => {
    expect(MedicalAllergyCreateSchema.parse(input)).toEqual({ ...input, severity: 'critical' });
    expect(MedicalAllergyCreateSchema.parse({ ...input, allergen: '🥜'.repeat(50), reactionDescription: 'ผื่น — rash' }).allergen).toBe('🥜'.repeat(50));
    expect(MedicalAllergyCreateSchema.safeParse({ ...input, allergen: 'a'.repeat(101) }).success).toBe(false);
  });
  it.each(['Pea\0nuts', '\ud800', '\udfff'])('rejects text PostgreSQL cannot preserve %j', text => {
    expect(MedicalAllergyCreateSchema.safeParse({ ...input, allergen: text }).success).toBe(false);
    expect(MedicalAllergyCreateSchema.safeParse({ ...input, reactionDescription: text }).success).toBe(false);
  });
});
