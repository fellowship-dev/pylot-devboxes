import { expect,it } from 'vitest';
import { GetObjectCommand,PutObjectCommand } from '@aws-sdk/client-s3';
import { s3NativeCustody } from './native-custody.js';
it('never expires a live owner and requires exact predecessor for conditional transfer',async()=>{
 let record:string|undefined;let generation=0;
 const s3={send:async(command:unknown)=>{
  if(command instanceof GetObjectCommand){if(!record)throw {$metadata:{httpStatusCode:404}};return {ETag:String(generation),Body:{transformToString:async()=>record}};}
  if(command instanceof PutObjectCommand){const i=command.input;if((i.IfNoneMatch && record)||(i.IfMatch && i.IfMatch!==String(generation)))throw {$metadata:{httpStatusCode:412}};record=String(i.Body);generation++;return {};}
  throw new Error('unexpected');
 }};
 const custody=s3NativeCustody(s3,'bucket');await custody.claim('stream-a','a');
 await expect(custody.claim('stream-a','b')).rejects.toThrow(/already consumed/);
 await expect(custody.claim('stream-a','b','wrong')).rejects.toThrow(/already consumed/);
 await custody.claim('stream-a','b','a');await custody.claim('stream-a','c','b');
 expect(JSON.parse(record!).owner).toBe('c');
});
it('claims fresh streams using conditional PUT even when missing-key GET would be forbidden',async()=>{
 let reads=0;let puts=0;
 const s3={send:async(command:unknown)=>{
  if(command instanceof GetObjectCommand){reads++;throw {$metadata:{httpStatusCode:403}};}
  if(command instanceof PutObjectCommand){puts++;expect(command.input.IfNoneMatch).toBe('*');return {};}
  throw new Error('unexpected');
 }};
 await s3NativeCustody(s3,'bucket').claim('stream-a','owner-a');expect(reads).toBe(0);expect(puts).toBe(1);
 await expect(s3NativeCustody(s3,'bucket').claim('stream-a','owner-b','owner-a')).rejects.toMatchObject({$metadata:{httpStatusCode:403}});
});
