import {afterEach,describe,expect,it,vi} from 'vitest';
import * as authentication from '../src/server/auth';
import {site,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import {eventReviewFixture} from './event-review-fixture';

afterEach(()=>vi.restoreAllMocks());
const origin='https://app.test';
const person=(id:string,guardianIds:string[]=[])=>({
  collection:'people',id,before:null,body:{id,name:'Event helper',guardianIds,coachIds:[],fields:{},bowTypes:[]}
});

async function setup(){
  const f=await eventReviewFixture();
  f.sql.exec('UPDATE site SET initialized=1');
  const {site_id:siteId,generation}=await site(f.db);
  for(const [id,role] of [['archer','participant'],['coach','coach']]){
    f.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
      .run(id,'Event helper',id+'@example.test',1,0,0);
    f.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify([role]));
  }
  await f.seed([person('linked',['archer']),person('guardian-only',['owner','manager']),
    person('missing-link',['owner']),person('both',['manager']),person('old',['coach'])]);
  for(const [id,personId,code] of [['archer','linked','H3J8MR'],['manager','both','P8D6AW'],
      ['other','missing-link','R4V6PQ'],['coach','old','T8NP6W']]){
    f.sql.prepare('INSERT INTO archer_profiles(generation,user_id,person_id,code) VALUES(?,?,?,?)')
      .run(personId==='old'?generation+1:generation,id,personId,code);
  }
  const actor=vi.spyOn(authentication,'currentUser').mockResolvedValue(f.owner);
  const log=vi.spyOn(console,'info').mockImplementation(()=>{});
  const selection={siteId,generation,actor:f.owner.id,personIds:['missing-link','linked','guardian-only','both','old'],
    scorerIds:['other','owner','manager']};
  const hosted={WORKSPACE_SITE_ID:siteId,HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'synthetic',
    HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'north',HOSTED_WORKSPACE_NAME:'North'};
  const post=(input:unknown=selection,env:Partial<Env>={},requestOrigin=origin)=>app.request('/api/admin/practice-scorers',
    {method:'POST',headers:{Origin:requestOrigin,'Content-Type':'application/json'},body:JSON.stringify(input)},
    {...f.env,APP_ORIGIN:origin,...env});
  return {...f,actor,log,selection,hosted,post};
}

describe('guided practice scorer preflight',()=>{
  it('uses a current profile and its own account link, never a name, guardian or profile in another generation',async()=>{
    const f=await setup(),before=f.counts(),state=await site(f.db);
    const {personIds,...scope}=f.selection;
    const result=await f.post();
    expect(result.status,await result.clone().text()).toBe(200);
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(await result.json()).toEqual({...scope,people:[
      {personId:'missing-link',blockedScorerId:'other'},{personId:'linked',selfScorerId:'archer'},
      {personId:'guardian-only'},{personId:'both',selfScorerId:'manager'},{personId:'old'}
    ]});
    expect(f.counts()).toEqual(before);
    expect(await site(f.db)).toEqual(state);
    expect(f.sql.prepare('SELECT route,method,status FROM metrics').all()).toEqual([
      {route:'/api/admin/practice-scorers',method:'POST',status:200}
    ]);
    expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/guardian-only|missing-link|Event helper|H3J8MR|@example/);
  });

  it('omits unselected blocked accounts, inactive owners and unrelated identities',async()=>{
    const f=await setup();
    f.sql.exec("UPDATE members SET active=0 WHERE user_id='archer'");
    const scope={siteId:f.selection.siteId,generation:f.selection.generation,actor:'owner',scorerIds:[]};
    const response=await f.post({...scope,personIds:['missing-link','linked']});
    expect(await response.json()).toEqual({...scope,people:[{personId:'missing-link'},{personId:'linked'}]});
  });

  it('rechecks hosted verification for the administrator, selected scorers and linked archers',async()=>{
    const f=await setup();
    f.sql.exec(`UPDATE "user" SET emailVerified=0 WHERE id='archer'`);
    const input={...f.selection,personIds:['linked']};
    expect(await (await f.post(input)).json()).toMatchObject({people:[{personId:'linked',selfScorerId:'archer'}]});
    expect(await (await f.post(input,f.hosted)).json()).toEqual({siteId:input.siteId,generation:1,actor:'owner',
      scorerIds:input.scorerIds,people:[{personId:'linked'}]});
    f.sql.exec(`UPDATE "user" SET emailVerified=0 WHERE id='other'`);
    expect((await f.post(input,f.hosted)).status).toBe(409);
    f.sql.exec(`UPDATE "user" SET emailVerified=0 WHERE id='owner'`);
    expect((await f.post({...input,scorerIds:[]},f.hosted)).status).toBe(403);
  });

  it('checks origin, exact actor, site, generation and current administrator access',async()=>{
    const f=await setup(),input=f.selection;
    expect((await f.post(input,{},'https://other.test')).status).toBe(403);
    f.actor.mockResolvedValueOnce(null);
    expect((await f.post()).status).toBe(401);
    f.actor.mockResolvedValueOnce(f.manager);
    expect((await f.post({...input,actor:f.manager.id})).status).toBe(403);
    expect((await f.post({...input,actor:f.manager.id})).status).toBe(403);
    expect((await f.post({...input,siteId:'another'})).status).toBe(409);
    expect((await f.post({...input,generation:2})).status).toBe(409);
    expect((await f.post(input,{...f.hosted,WORKSPACE_SITE_ID:'another'})).status).toBe(409);
    f.sql.exec(`UPDATE members SET roles='["scorer"]' WHERE user_id='owner'`);
    expect((await f.post()).status).toBe(403);
    f.sql.exec(`UPDATE members SET roles='["admin"]',active=0 WHERE user_id='owner'`);
    expect((await f.post()).status).toBe(403);
    f.sql.exec(`UPDATE members SET active=1 WHERE user_id='owner'; UPDATE "session" SET expiresAt=0 WHERE userId='owner'`);
    expect((await f.post()).status).toBe(403);
  });

  it('rejects the entire selection when a person or regular scorer is no longer available',async()=>{
    const f=await setup();
    const unavailable=async(overrides:object)=>{
      const response=await f.post({...f.selection,...overrides});
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({error:'Refresh and choose your archers and scorers again.',requestId:expect.any(String)});
    };
    for(const id of ['unknown','archer','coach'])await unavailable({scorerIds:['manager',id]});
    await unavailable({personIds:['linked','unknown']});
    f.sql.exec(`UPDATE members SET roles='["participant"]' WHERE user_id='manager'`);
    await unavailable({});
    f.sql.exec(`UPDATE members SET roles='["scorer"]',active=0 WHERE user_id='manager'`);
    await unavailable({});
    f.sql.exec(`UPDATE aggregates SET deleted=1 WHERE collection='people' AND id='linked'`);
    await unavailable({scorerIds:[]});
  });

  it('rejects malformed, duplicate and oversized selections before looking up identities',async()=>{
    const f=await setup();
    for(const override of [{personIds:[]},{personIds:['linked','linked']},{scorerIds:['owner','owner']},
      {scorerIds:['owner','manager','other','coach']},{scorerIds:undefined},{personIds:Array.from({length:101},(_,i)=>String(i))},
      {siteId:''},{actor:' owner'},{generation:0},{generation:1.5},{generation:'1'},{scorerIds:[null]},{personIds:[42]},
      {personIds:['p\u0000']},{personIds:['\ud800']},{personIds:['p'.repeat(201)]},{scorerIds:['__proto__']},{name:'Private'}]){
      expect((await f.post({...f.selection,...override})).status).toBe(400);
    }
    expect((await f.post({...f.selection,personIds:['x'.repeat(131_072)]})).status).toBe(413);
  });

  it('preserves all 100 positions within the D1 parameter limit',async()=>{
    const f=await setup(),personIds=Array.from({length:100},(_,i)=>'row-'+(100-i));
    await f.seed(personIds.map(id=>person(id)));
    const response=await f.post({...f.selection,personIds});
    expect(await response.json()).toEqual({siteId:f.selection.siteId,actor:'owner',generation:1,
      scorerIds:f.selection.scorerIds,people:personIds.map(personId=>({personId}))});
  });
});
