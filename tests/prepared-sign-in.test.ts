import {describe,it,expect} from 'vitest';
import {ApiFailure,ApiTransportFailure} from '../src/client/api';
import {canUsePreparedScoring} from '../src/client/prepared-sign-in';

describe('prepared scoring sign-in fallback',()=>{
 it.each(['network','timeout'] as const)('allows existing local records after %s failure',kind=>{
  expect(canUsePreparedScoring(new ApiTransportFailure(kind))).toBe(true);
 });
 it.each([429,500,502,503,504])('allows existing local records when service responds %s',status=>{
  expect(canUsePreparedScoring(new ApiFailure('unavailable',status))).toBe(true);
 });
 it.each([200,400,401,403,404,409])('does not treat an invalid response or rejected identity (%s) as offline',status=>{
  expect(canUsePreparedScoring(new ApiFailure('rejected',status))).toBe(false);
 });
 it('does not continue a cancelled attempt or a failed local identity/crypto check',()=>{
  expect(canUsePreparedScoring(new ApiTransportFailure('cancelled'))).toBe(false);
  expect(canUsePreparedScoring(new Error('Identity mismatch'))).toBe(false);
 });
});
