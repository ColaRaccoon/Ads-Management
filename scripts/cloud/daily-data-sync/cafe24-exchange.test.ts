import assert from "node:assert/strict";
import test from "node:test";
import { cafe24SaleProjection } from "../../../apps/api/src/daily-sync/cafe24-order-adapter";
import { cafe24Chunk } from "../../../apps/api/src/daily-sync/cafe24-scheduled-chunk";
import { verifiedCafe24V1Statuses, requiresCafe24RawAllItemsEvidence } from "../../../apps/api/src/daily-sync/sync-contract";

process.env.DAILY_SYNC_CAFE24_VERIFIED_V1_STATUSES = JSON.stringify(["N40","N50","E40"]);
process.env.DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED = "true";
process.env.DAILY_SYNC_CAFE24_RAW_ALL_ITEMS_V1_VERIFIED_AT = new Date().toISOString().slice(0,10);
const first = { orderNo:"TEST",lineOrderNo:"original",productNo:"P1",optionValue:"s",quantity:"1",salePriceKrw:"19800",lineStatus:"E40" };
const extra = { ...first,lineStatus:"N40",lineOrderNo:"replacement" };
const link = {claim_code:"CLAIM-A"};

test("an exchange and a separate same-product purchase count once each, independent of item order",()=>{
  const other={...extra,lineOrderNo:"separate",lineStatus:"N50"};
  const a=cafe24SaleProjection([first,other,extra] as any,[link,{},link]);
  const b=cafe24SaleProjection([extra,first,other] as any,[link,link,{}]);
  assert.deepEqual(a.lines,[first,other]);
  assert.equal(a.signature,b.signature);
  assert.equal(a.lines.reduce((n,line)=>n+Number(line.salePriceKrw),0),39600);
  assert.equal(JSON.stringify(a.lines).includes("CLAIM-A"),false);
  assert.ok(verifiedCafe24V1Statuses().has("N50"));
  assert.ok(requiresCafe24RawAllItemsEvidence("E40"));
  assert.throws(()=>verifiedCafe24V1Statuses({DAILY_SYNC_CAFE24_VERIFIED_V1_STATUSES:'["E99"]'}));
});

test("unknown or ambiguous exchange relationships cannot suppress legitimate sales",()=>{
  for (const changed of [{optionValue:"other"},{salePriceKrw:"0"},{quantity:"2"},{orderNo:"foreign"},{productNo:"P2"}])
    assert.throws(()=>cafe24SaleProjection([first,{...extra,...changed}] as any,[link,link]));
  assert.throws(()=>cafe24SaleProjection([first,extra] as any,[link,{}]));
  assert.throws(()=>cafe24SaleProjection([first,extra,{...extra,lineOrderNo:"another"}] as any,[link,link,link]));
  assert.equal(cafe24SaleProjection([extra,{...extra,lineOrderNo:"another"}] as any,[link,link]).lines.length,2);
});

test("both passes verify all three items while only the two paid lines are published",async()=>{
  const order={order_id:"TEST",shop_no:1,order_date:"2026-10-11T12:00:00+09:00",payment_amount:"54700",currency:"KRW",
    payment_method:["card"],actual_order_amount:{order_price_amount:"54700",payment_amount:"54700",shipping_fee:"0"}};
  const item={order_item_code:"original",product_no:"1",product_name:"test product",option_value:"test option",
    quantity:"1",product_price:"19800",order_status:"E40",...link};
  let state:any=null,calls=0;
  for(let i=0;i<6;i++) {
    const r=await cafe24Chunk({connectionId:"connection",mallId:"didadi0729",shopKey:"shop1",day:"2026-10-11",
      state,deadlineAt:Date.now()+55_000,count:async()=>1,listing:async()=>[order],items:async()=>{
        calls++;
        return [item,{...item,order_item_code:"extra",product_no:"2",product_price:"34900",order_status:"N50",claim_code:null},
          {...item,order_item_code:"replacement",order_status:"N40"}];
      }});
    if(r.snapshot){
      assert.equal(calls,2);
      assert.deepEqual(r.snapshot.orders.map(line=>line.lineOrderNo),["original","extra"]);
      assert.equal(r.state.items[0].length,3);
      assert.equal(JSON.stringify(r.snapshot).includes("CLAIM-A"),false);
      return;
    }
    state=JSON.parse(JSON.stringify(r.state));
  }
  assert.fail();
});
