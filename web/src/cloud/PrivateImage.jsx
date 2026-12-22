import { createContext, useContext, useEffect, useState } from 'react';
import { bucketName, imagePath } from './sync.js';

export const Images = createContext(null);

export default function PrivateImage({src,alt}) {
  const {client, owner, library, images} = useContext(Images);
  const name = imagePath.exec(src)?.[1];
  const available = images?.includes(name);
  const path = available ? [owner,library,name].join('/') : null;
  const [result,setResult] = useState(null);
  useEffect(() => {
    if (!path) return;
    let active = true, url;
    client.storage.from(bucketName).download(path).then(({data,error}) => {
      if (!active) return;
      if (!error) url = URL.createObjectURL(data);
      setResult({path,url});
    }).catch(() => { if (active) setResult({path}); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  },[path,client]);
  if (!name) return <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />;
  if (!available) return <span className="muted">［图片尚未同步］</span>;
  if (result?.path !== path) return <span className="muted">图片加载中…</span>;
  return result.url ? <img src={result.url} alt={alt}/> : <span className="muted">［图片加载失败］</span>;
}
