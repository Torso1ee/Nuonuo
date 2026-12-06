//! 首次启动时创建示例目录与知识点

use crate::directories;
use crate::graph::{self, Origin, RelInput};
use crate::knowledge;
use crate::settings;
use crate::util::{R, query_i64};
use rusqlite::Connection;
use serde_json::json;

const TREE: &[(&str, &[(&str, &[&str])])] = &[
    ("数学", &[("高等数学", &["极限", "微积分", "无穷级数"]), ("线性代数", &["矩阵", "特征值与特征向量"]), ("概率论", &["随机变量", "概率分布"])]),
    ("计算机", &[("计算机组成原理", &[]), ("操作系统", &[]), ("数据结构", &[])]),
    ("英语", &[("词汇", &[]), ("语法", &[])]),
];

pub fn seed_if_empty(c: &Connection) -> R<()> {
    if std::env::var("KB_NO_SEED").is_ok() || settings::get_raw(c, "seeded")?.is_some() || query_i64(c, "SELECT COUNT(*) FROM directories", [])? > 0 {
        return Ok(());
    }
    for (a, subs) in TREE {
        let ad = directories::create(c, Some(a), None, None)?;
        for (b, leaves) in *subs {
            let bd = directories::create(c, Some(b), ad["id"].as_i64(), None)?;
            for leaf in *leaves {
                directories::create(c, Some(leaf), bd["id"].as_i64(), None)?;
            }
        }
    }
    let samples = [
        json!({
            "title": "超几何分布",
            "template": "formula",
            "directory_path": "数学/概率论/概率分布",
            "tags": ["离散分布", "期望与方差"],
            "difficulty": 3,
            "importance": 4,
            "source": "示例知识点",
            "content": "从含有 $M$ 件次品的 $N$ 件产品中，**不放回**地任取 $n$ 件，其中次品数 $X$ 服从超几何分布，记作 $X \\sim H(N, M, n)$。\n\n适用条件：有限总体、不放回抽样、每件产品只有两类。",
            "formula": "$$P(X=k)=\\frac{\\binom{M}{k}\\binom{N-M}{n-k}}{\\binom{N}{n}},\\quad k=\\max(0,n-N+M),\\dots,\\min(n,M)$$\n\n$$E(X)=\\frac{nM}{N}$$\n\n$$D(X)=\\frac{nM(N-M)(N-n)}{N^2(N-1)}$$",
            "proof": "设 $X=\\sum_{i=1}^{n} X_i$，其中 $X_i=1$ 表示第 $i$ 次取到次品。由对称性 $P(X_i=1)=\\frac{M}{N}$，故\n\n$$E(X)=\\sum_{i=1}^n E(X_i)=\\frac{nM}{N}$$\n\n对 $i\\neq j$，$P(X_i=1,X_j=1)=\\frac{M(M-1)}{N(N-1)}$，于是\n\n$$\\operatorname{Cov}(X_i,X_j)=\\frac{M(M-1)}{N(N-1)}-\\frac{M^2}{N^2}=-\\frac{M(N-M)}{N^2(N-1)}$$\n\n$$D(X)=n\\cdot\\frac{M}{N}\\Big(1-\\frac{M}{N}\\Big)+n(n-1)\\operatorname{Cov}(X_i,X_j)=\\frac{nM(N-M)(N-n)}{N^2(N-1)}$$",
            "examples": "10 件产品中有 3 件次品，不放回取 4 件，次品数 $X\\sim H(10,3,4)$，$E(X)=\\frac{4\\times 3}{10}=1.2$。",
            "pitfalls": "- 与二项分布区分：二项分布是**有放回**（或总体无限）。\n- 当 $N\\to\\infty$ 且 $\\frac{M}{N}\\to p$ 时，超几何分布近似于二项分布 $B(n,p)$。\n- 方差中的 $\\frac{N-n}{N-1}$ 称为有限总体修正系数。",
            "cards": [
                { "type": "qa", "prompt": "什么是超几何分布？写出 $X \\sim H(N, M, n)$ 的含义。", "answer": "{{kp.content}}" },
                { "type": "formula", "prompt": "设 $X \\sim H(N, M, n)$，写出其期望 $E(X)$。", "answer": "$$E(X)=\\frac{nM}{N}$$" },
                { "type": "formula", "prompt": "设 $X \\sim H(N, M, n)$，写出其方差 $D(X)$。", "answer": "$$D(X)=\\frac{nM(N-M)(N-n)}{N^2(N-1)}$$" },
                { "type": "cloze", "prompt": "超几何分布的适用条件：有限总体、{{不放回}}抽样；当总体很大时可用{{二项分布}}近似。", "answer": "" },
                { "type": "proof", "prompt": "推导超几何分布的期望与方差。", "answer": "{{kp.proof}}" }
            ]
        }),
        json!({
            "title": "meticulous",
            "template": "vocabulary",
            "directory_path": "英语/词汇",
            "tags": ["形容词"],
            "formula": "/məˈtɪkjələs/",
            "content": "adj. 一丝不苟的；极其仔细的",
            "examples": "- She is *meticulous* about her work.（她对工作一丝不苟。）",
            "pitfalls": "近义词：careful, thorough, scrupulous"
        }),
        json!({
            "title": "快速排序的时间复杂度",
            "template": "programming",
            "directory_path": "计算机/数据结构",
            "tags": ["排序", "算法"],
            "content": "平均时间复杂度 $O(n\\log n)$，最坏 $O(n^2)$（每次划分极不平衡，如对已排序数组总选第一个元素为基准）。空间复杂度平均 $O(\\log n)$（递归栈）。不稳定排序。",
            "examples": "```python\ndef quick_sort(a):\n    if len(a) <= 1:\n        return a\n    pivot = a[len(a) // 2]\n    return (quick_sort([x for x in a if x < pivot])\n            + [x for x in a if x == pivot]\n            + quick_sort([x for x in a if x > pivot]))\n```",
            "pitfalls": "随机选择基准或三数取中可以避免最坏情况。"
        }),
    ];
    let mut first = None;
    for s in &samples {
        let input = knowledge::parse_input(c, s, false)?;
        let id = knowledge::create(c, input)?;
        first.get_or_insert(id);
    }
    if let Some(hyper) = first {
        seed_graph(c, hyper)?;
    }
    settings::set_raw(c, "seeded", "true")?;
    Ok(())
}

/// 示例知识网络：以"超几何分布"（第一个示例知识点）为中心
fn seed_graph(c: &Connection, hyper: i64) -> R<()> {
    let mut ids = vec![hyper];
    for (title, dir, content) in [
        ("排列组合", "数学/概率论", "从 $n$ 个不同元素中取 $k$ 个的组合数为 $\\binom{n}{k}=\\frac{n!}{k!(n-k)!}$。"),
        ("二项分布", "数学/概率论/概率分布", "$n$ 次独立重复试验中成功次数 $X\\sim B(n,p)$，$P(X=k)=\\binom{n}{k}p^k(1-p)^{n-k}$，$E(X)=np$，$D(X)=np(1-p)$。"),
        ("不放回抽样", "数学/概率论", "每次抽取后不放回总体，各次抽取结果不独立。"),
        ("和的方差公式", "数学/概率论/随机变量", "$$D\\Big(\\sum_i X_i\\Big)=\\sum_i D(X_i)+\\sum_{i\\neq j}\\operatorname{Cov}(X_i,X_j)$$"),
    ] {
        let input = knowledge::parse_input(c, &json!({ "title": title, "directory_path": dir, "content": content, "source": "示例知识点", "template": "concept" }), false)?;
        ids.push(knowledge::create(c, input)?);
    }
    for (s, t, kind, why) in [
        (1, 0, "prerequisite_of", "超几何分布的概率由组合数计算。"),
        (2, 0, "contrasts_with", "二项分布为**有放回**（独立）抽样，超几何分布为**不放回**抽样。"),
        (0, 3, "applies_to", "超几何分布描述不放回抽样中某类个体的数量。"),
        (4, 0, "prerequisite_of", "把 $X$ 写成示性变量之和，用和的方差公式推导 $D(X)$。"),
    ] {
        graph::create_raw(c, &RelInput { explanation: why.into(), ..RelInput::new(ids[s], ids[t], kind) }, &Origin::default())?;
    }
    Ok(())
}
