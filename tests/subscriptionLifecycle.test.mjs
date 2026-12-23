import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { subscriptionLedger } from "../billing/subscriptions.mjs";
import { createAppServer } from "../server.mjs";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const events = new Map();
  const adapter = { async readEvent(id) { return events.get(id); } };
  const plan = { priceMinor: 5000, currency:"SAR", id:"sandbox" };
  const ledger = subscriptionLedger({ db, provider:adapter, plan, now:()=>150 });
  ledger.bind({owner:"A",subscriptionId:"sub-A"});
  ledger.bind({owner:"B",subscriptionId:"sub-B"});
  const paid = {kind:"paid", owner:"A", planId:plan.id, subscriptionId:"sub-A", id:"e1", invoice:"i1", payment:"p1", sequence:1,
    currency:"SAR", amount:5000, starts:100, ends:200};
  const apply = event => {
    events.set(event.id,event);
    return ledger.reconcile(event.id);
  };
  return { ledger, adapter, paid, apply, db };
}

test("F12 no entitlement from declined payment, duplicate event or wrong price", async t => {
  const {ledger,apply,paid} = fixture(t);
  assert.throws(()=>ledger.bind({owner:"B",subscriptionId:"sub-A"}),/ALREADY_BOUND/);
  await assert.rejects(ledger.reconcile("unknown"),/UNCONFIRMED_EVENT/);
  await assert.rejects(apply({...paid,amount:1}),/INVOICE_MISMATCH/);
  await assert.rejects(apply({...paid,currency:"USD"}),/INVOICE_MISMATCH/);
  assert.equal(ledger.status("A").active,false);
  await apply({...paid,kind:"declined",id:"fail"});
  assert.equal(ledger.status("A").active,false);
  const approved = {...paid,sequence:2};
  const results = await Promise.all([apply(approved),apply(approved)]);
  assert.deepEqual(results.map(r=>r.duplicate),[false,true]);
  assert.equal(ledger.status("A").active,true);
  assert.equal(ledger.status("B").active,false);
  assert.equal(ledger.invoices("A").length,1);
  assert.equal(ledger.invoices("B").length,0);
  await assert.rejects(apply({...approved,ends:300}),/EVENT_CONFLICT/);
  await assert.rejects(apply({...approved,id:"new",sequence:3}),/OVERLAPPING/);
  assert.equal(ledger.status("A",200).active,false);
});

test("F12 renewal, network loss, ordered replay, end-of-term cancellation and matched refund", async t => {
  const {ledger,adapter,apply,paid} = fixture(t);
  const next = {...paid, sequence:2, starts:200, ends:300, id:"e2", invoice:"i2", payment:"p2"};
  const original = adapter.readEvent;
  adapter.readEvent = async () => { throw Error("offline"); };
  await assert.rejects(apply(paid), /offline/);
  assert.equal(ledger.status("A").active,false);
  adapter.readEvent = original;
  await assert.rejects(apply(next),/REPLAY_IN_ORDER/);
  await apply(paid);
  await apply(next);
  assert.equal(ledger.status("A",200).active,true);
  await apply({id:"e3",kind:"cancelled",subscriptionId:"sub-A",owner:"A",planId:paid.planId,sequence:3});
  assert.deepEqual(ledger.status("A",250),{active:true,paidThrough:300,renews:false});
  assert.equal(ledger.status("A",300).active,false);
  await assert.rejects(apply({...next,id:"e4",sequence:4}),/CANCELLED/);
  const refund = {...next,kind:"refunded",id:"e4",sequence:4};
  await assert.rejects(apply({...refund,payment:"p1"}),/REFUND_MISMATCH/);
  await assert.rejects(apply({...refund,subscriptionId:"sub-B",owner:"B",sequence:1}),/REFUND_MISMATCH/);
  await apply(refund);
  assert.equal(ledger.status("A",250).active,false);
  assert.equal(ledger.status("A",150).active,true);
  assert.deepEqual(ledger.invoices("A").map(row=>row.refunded),[0,1]);
});

async function localApi(t, mode = "true") {
  const env = { NODE_ENV:"test", APP_ACCESS_PASSWORD:randomUUID(), APP_SESSION_SECRET:randomUUID(), FRANKLIN_REQUIRE_SUBSCRIPTION:mode };
  const options = {env, now:()=>new Date(150), fetch:async () => { throw Error("no network in billing tests"); }};
  const server = createAppServer(options);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  let cookie="";
  const call = (path,method="GET",body)=>fetch("http://127.0.0.1:"+server.address().port+"/api/"+path,
    {method,headers:{cookie,"content-type":"application/json"},body:JSON.stringify(body)});
  assert.equal((await call("search","POST",{})).status,401);
  const login = await call("login","POST",{password:env.APP_ACCESS_PASSWORD});
  cookie = login.headers.get("set-cookie").split(";")[0];
  return {options,call};
}

test("F12 API access uses a separately resolved identity and fails closed without the adapter", async t => {
  const {ledger,apply,paid} = fixture(t);
  const {options,call} = await localApi(t);
  assert.equal((await call("search","POST",{})).status,503);
  options.subscriptionLedger = ledger;
  options.resolveSubscriber = async () => "B";
  assert.equal((await call("search","POST",{owner:"A"})).status,403);
  await apply(paid);
  assert.equal((await (await call("subscription?owner=A")).json()).invoices.length,0);
  options.resolveSubscriber = async () => "A";
  const {active,invoices} = await (await call("subscription")).json();
  assert.equal(active,true);
  assert.equal(invoices[0].amount,5000);
  assert.equal(invoices[0].currency,"SAR");
  assert.equal(invoices[0].payment,undefined);
  assert.equal((await (await call("search","POST",{query:"INTC"})).json()).error.code,"FMP_NOT_CONFIGURED");
  await apply({...paid,id:"refund",sequence:2,kind:"refunded"});
  assert.equal((await call("search","POST",{})).status,403);
});

test("F12 every event must match the bound owner and plan before it can consume a sequence", async t => {
  const {ledger,paid,apply,db} = fixture(t);
  for (const kind of ["paid","cancelled","declined","refunded"]) {
    for (const wrong of [{owner:"B"},{planId:"other"},{subscriptionId:"sub-B"}]) {
      await assert.rejects(apply({...paid,kind,...wrong}), /SUBSCRIPTION_MISMATCH/);
    }
    await assert.rejects(apply({...paid,kind,owner:undefined}), /UNCONFIRMED_EVENT/);
    await assert.rejects(apply({...paid,kind,planId:undefined}), /UNCONFIRMED_EVENT/);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM billing_events").get().n, 0);
  await apply(paid);
  await assert.rejects(apply({...paid,owner:"B"}), /SUBSCRIPTION_MISMATCH/);
  const refund = {...paid,id:"e2",kind:"refunded",sequence:2};
  await assert.rejects(apply({...refund,ends:201}), /REFUND_MISMATCH/);
  assert.equal(ledger.status("A").active,true);
  assert.equal(ledger.status("B").active,false);
  await apply({...refund,starts:undefined,ends:undefined});
  assert.equal(ledger.status("A").active,false);
  await apply({...paid,id:"e3",sequence:3,kind:"cancelled",payment:{extra:"discard"}});
  assert.doesNotMatch(db.prepare("SELECT normalized FROM billing_events WHERE id='e3'").get().normalized, /discard/);
});

test("F12 all paid routes enforce the current subscription before contacting any provider", async t => {
  const {ledger,apply,paid} = fixture(t);
  const {options,call} = await localApi(t, " TRUE ");
  await apply(paid);
  options.subscriptionLedger = ledger;
  options.resolveSubscriber = async () => "B";
  for (const route of ["search","research-data","timing-market","parse-investment-analyst","parse-external-analysis","parse-external-analysis-supplement"]) {
    const response = await call(route+"?owner=A","POST",{owner:"A",subscriptionId:"sub-A"});
    assert.equal(response.status,403,route);
    assert.equal((await response.json()).error.code,"SUBSCRIPTION_REQUIRED");
  }
  options.resolveSubscriber = async () => "A";
  options.now = () => new Date(200);
  assert.equal((await call("timing-market","POST",{})).status,403);
  const view = await call("subscription");
  assert.match(view.headers.get("cache-control"),/no-store/);
  const result = await view.json();
  assert.equal(result.active,false);
  assert.equal(result.invoices.length,1);
});

test("F12 malformed configuration, missing identity, inconsistent account and adapter outage fail closed", async t => {
  const unavailable = await localApi(t,"invalid");
  assert.equal((await unavailable.call("search","POST",{})).status,503);
  const {options,call} = await localApi(t,"1");
  const request = () => call("search","POST",{query:"INTC"});
  const valid = {active:true,paidThrough:200,renews:true,owner:"A",internal:"private"};
  options.subscriptionLedger = {status:async()=>valid};
  options.resolveSubscriber = async()=>({owner:"A"});
  assert.equal((await request()).status,401);
  options.resolveSubscriber = async()=>{throw Error("offline");};
  assert.equal((await request()).status,503);
  options.resolveSubscriber = async()=>"A";
  for (const invalid of [null, {active:"true"}, {active:true}, {...valid,owner:"B"}]) {
    options.subscriptionLedger.status = async()=>invalid;
    assert.equal((await request()).status,503);
  }
  options.subscriptionLedger.status = async()=>{throw Error("offline");};
  assert.equal((await request()).status,503);
  options.subscriptionLedger.status = async()=>({...valid,paidThrough:150});
  assert.equal((await request()).status,403);
  options.subscriptionLedger.status = async()=>valid;
  const invoice = {id:"i1",owner:"B",amount:5000,currency:"SAR",starts:100,ends:200,refunded:0,payment:"discard"};
  options.subscriptionLedger.invoices = async()=>[invoice];
  assert.equal((await call("subscription")).status,503);
  invoice.owner = "A";
  const account = await (await call("subscription")).json();
  assert.equal(account.active,true);
  assert.equal(account.invoices[0].id,"i1");
  assert.doesNotMatch(JSON.stringify(account), /private|discard|owner/);
});
