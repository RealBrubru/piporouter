const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const endpoint = 'nvidia/nvfp4';
const model = 'nvidia/nemotron-3.5-lightning:free';
const params = ['max_tokens','reasoning','tools','tool_choice'];
const pricing = {prompt:'0',completion:'0',request:'0',image:'0'};
const listing = {id:model,context_length:262144,architecture:{input_modalities:['text'],output_modalities:['text']},supported_parameters:params,pricing};
const route = {model_id:model,tag:endpoint,provider_name:'Fixture Nvidia',status:0,context_length:262144,max_prompt_tokens:262144,max_completion_tokens:1024,supported_parameters:params,pricing};
const toolCall = {index:0,id:'call_dogfood_sum',type:'function',function:{name:'local_sum',arguments:'{ "a": 2, "b": 5 }'}};
const reasoning = [{type:'reasoning.text',text:'Synthetic tool plan',id:null,index:0}];
const dir = '/state';
const settings = JSON.parse(fs.readFileSync(dir+'/settings.json'));
const write = (res, status, value) => {
  res.writeHead(status,{'content-type':'application/json'});
  res.end(JSON.stringify(value));
};
https.createServer({key:fs.readFileSync('/fixture/tls/key.pem'),cert:fs.readFileSync('/fixture/tls/cert.pem')}, async (req,res) => {
  const path = decodeURIComponent(req.url);
  if (req.method === 'GET') {
    fs.appendFileSync(dir+'/discovery.log',path+'\n');
    if (path === '/api/v1/models' || path === '/api/v1/models/user') return write(res,200,{data:[listing]});
    if (path.endsWith('/endpoints')) return write(res,200,{data:{id:model,endpoints:[route]}});
    if (path === '/api/v1/key') return write(res,200,{data:{limit:0.01,limit_remaining:0.01,usage:0}});
    if (path === '/api/v1/credits') return write(res,200,{data:{total_credits:0,total_usage:0}});
    return write(res,404,{error:'fixture_route'});
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const log=dir+'/submissions.log';
  const turn=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').length+1:1;
  fs.appendFileSync(log,turn+'\n');
  try {
    assert.equal(path,'/api/v1/chat/completions');
    assert.equal(body.model,model);
    assert.equal(body.max_tokens,settings.maxCompletionTokens);
    assert.equal(body.stream,false);
    assert.deepEqual(body.provider.only,[endpoint]);
    assert.equal(body.provider.allow_fallbacks,false);
    assert.deepEqual(body.provider.max_price,{prompt:0,completion:0,request:0,image:0});
    let message, finishReason;
    const toolCase = settings.testToolCase === true;
    if (turn===1) {
      message={role:'assistant',content:'OK',reasoning:'Synthetic tool plan',reasoning_details:reasoning,refusal:null};
    } else if(turn===2) {
      message={role:'assistant',content:'SECOND OK',reasoning:'Synthetic tool plan',reasoning_details:reasoning,refusal:null};
    } else if(turn===3 && toolCase) {
      message={role:'assistant',content:null,tool_calls:[toolCall],reasoning:'Synthetic tool plan',reasoning_details:reasoning,refusal:null};
      finishReason='tool_calls';
    } else if(turn===4 && toolCase) {
      const tool=body.messages.at(-1);
      assert.equal(tool.role,'tool');
      assert.equal(tool.tool_call_id,toolCall.id);
      assert.deepEqual(JSON.parse(tool.content),{sum:7});
      message={role:'assistant',content:'7'};
    } else if(turn===3) {
      message={role:'assistant',content:null,reasoning:'Synthetic token limit',reasoning_details:reasoning,refusal:null};
    } else if(turn===4) {
      message={role:'assistant',content:'CONTINUED'};
    } else if(turn===5 || turn===6) { // one automatic conversation, text only
      assert.equal(body.tools,undefined);
      assert.equal(body.messages.some(item=>item.role==='assistant'),turn===6);
      message={role:'assistant',content:'AUTOMATIC',...(turn===5?{reasoning:'Synthetic plan',reasoning_details:reasoning}:{}),refusal:null};
    } else throw Error('unexpected submission');
    const id='gen-dogfood-fixture-'+turn;
    res.setHeader('x-generation-id',id);
    return write(res,200,{id,model,provider:'Fixture Nvidia',choices:[{index:0,message,finish_reason:finishReason || (turn===3?'length':'stop')}],
      usage:{prompt_tokens:20,completion_tokens:turn===3?body.max_tokens:4,total_tokens:20+(turn===3?body.max_tokens:4),cost:0,is_byok:false,
        prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:0}}});
  } catch {
    return write(res,422,{error:'fixture_contract'});
  }
}).listen(443,'127.0.0.1');
