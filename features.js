(function(){
if('serviceWorker' in navigator)navigator.serviceWorker.register('sw.js');
function get(k,d){try{return JSON.parse(localStorage.getItem(k))||d}catch(e){return d}}
function set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}
function btn(text){var b=document.createElement('button');b.type='button';b.textContent=text;b.style.cssText='display:block;margin:0 auto 10px;padding:10px 18px;border:2px solid #0d6b4d;border-radius:12px;background:#fff;color:#0d6b4d;font-weight:800';return b}
var favs=get('ashour_fav',[]),only=false,grid=document.getElementById('productsGrid');
function paint(){grid.querySelectorAll('[data-name]').forEach(function(card){
 var n=card.getAttribute('data-name'),h=card.querySelector('.fav');
 if(!h){h=document.createElement('button');h.type='button';h.className='fav';h.setAttribute('aria-label','المفضلة');h.style.cssText='position:absolute;top:6px;left:6px;z-index:5;width:36px;height:36px;border-radius:50%;background:#fff;color:#c62828;font-size:20px;border:1px solid #dde5e0';card.style.position='relative';card.appendChild(h);
  h.onclick=function(e){e.stopPropagation();var i=favs.indexOf(n);if(i<0)favs.push(n);else favs.splice(i,1);set('ashour_fav',favs);paint()}}
 var t=favs.indexOf(n)<0?'♡':'♥';if(h.textContent!==t)h.textContent=t;
 card.style.display=only&&favs.indexOf(n)<0?'none':''})}
var f=btn('♥ المفضلة فقط'),cats=document.getElementById('categories');cats.parentNode.insertBefore(f,cats);
f.onclick=function(){if(!only&&!favs.length){showToast('اضغط ♡ على منتج لتضيفه للمفضلة','error');return}only=!only;f.textContent=only?'عرض كل المنتجات':'♥ المفضلة فقط';paint()};
new MutationObserver(paint).observe(grid,{childList:true});paint();
var list=document.getElementById('cartList'),again=btn('↻ أعد آخر طلبية');list.parentNode.insertBefore(again,list);
again.onclick=function(){var last=get('ashour_last',null);if(!last){showToast('ما في طلبية سابقة على هذا الهاتف','error');return}
 var miss=0;Object.keys(last).forEach(function(n){if(products.some(function(p){return p.name===n}))cart[n]=last[n];else miss++});
 saveCart();updateCart();showToast(miss?'رجعت الطلبية، وفي '+miss+' صنف لم يعد موجوداً':'رجعت آخر طلبية، راجعها قبل الإرسال')};
window.addEventListener('load',function(){var send=window.saveOrderToFirebase;if(!send)return;
 window.saveOrderToFirebase=async function(items){var copy=JSON.parse(JSON.stringify(items)),r=await send.apply(this,arguments);set('ashour_last',copy);return r}});
})();
