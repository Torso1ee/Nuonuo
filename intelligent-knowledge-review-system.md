# Intelligent Knowledge Memory and Review System

## Project Goal

Develop a personal knowledge management tool for long-term learning and memory. It should support structured storage and organization of knowledge, active recall, and intelligent review.

Use forgetting curves and spaced repetition to adjust review intervals dynamically according to the user's mastery and automatically generate a daily review plan. The goal is to support long-term retention with a manageable time investment.

Provide open AI integration so users can save valuable knowledge directly from other AI tools while learning, without manually copying and organizing it.

## Core Data Model: Knowledge Points and Review Cards

A **knowledge point** is a structured unit of knowledge, organized in the knowledge base. A **review card** is an independently scheduled prompt derived from a knowledge point. These are separate entities in a one-to-many relationship: one knowledge point can have multiple review cards, and each card has its own memory state, review history, and next review time. Knowledge content and review state are managed independently. Knowledge-point mastery and review information can be presented by aggregating its cards.

For example, a knowledge point about the hypergeometric distribution can produce separate cards for its definition, expected value, variance, conditions of use, and derivation. Remembering the expected value should not require repeatedly reviewing it merely because the variance is difficult to recall.

## Core Functional Requirements

### 1. Knowledge Point Management

- Create, edit, delete, move, search, and favorite knowledge points.
- Edit and render rich content in Markdown.
- Render LaTeX mathematics, including inline and display formulas.
- Support images, tables, code blocks, and syntax highlighting.
- Link knowledge points and provide bidirectional references.
- Add tags, difficulty, importance, and sources.
- Support bulk import and export.

### 2. Knowledge Directory Management

Organize knowledge in a multilevel tree with unlimited nesting, drag-and-drop ordering, directory moves, and search across directories. For example:

```text
Mathematics
├── Higher Mathematics
│   ├── Limits
│   ├── Calculus
│   └── Infinite Series
├── Linear Algebra
│   ├── Matrices
│   └── Eigenvalues and Eigenvectors
└── Probability Theory
    ├── Random Variables
    └── Probability Distributions
Computer Science
├── Computer Organization
├── Operating Systems
└── Data Structures
English
├── Vocabulary
└── Grammar
```

Allow review by selected directory, tag, or the entire knowledge base.

### 3. Knowledge Point and Card Structure

A knowledge point should support:

- Title and detailed explanation
- Mathematical formulas, proofs or derivations, and representative examples
- Common mistakes and precautions
- Directory, tags, difficulty, importance, and source
- Associated recall questions or prompts and model answers
- Access to current memory status, review history, and next scheduled review through its associated cards

Support templates for different kinds of knowledge, such as mathematical theorems, formulas, concepts, English vocabulary, programming knowledge, and incorrectly answered problems. Review cards hold the appropriate prompts and answers and maintain their own review state.

### 4. Active Recall

Reviews should encourage users to retrieve knowledge rather than simply reread it. Support:

- **Question and answer:** Show a question first; reveal the answer after the user attempts it.
- **Fill in the blank:** Hide key concepts, formulas, or conclusions.
- **Formula recall:** Recall a formula from its name, conditions, or use.
- **Proof and derivation:** Recall a proof from a theorem and given conditions.
- **Incorrect problem review:** Retry previously missed problems.
- **Free recall:** Show only the knowledge point title and ask the user to recall its content.
- **AI quiz:** Generate questions from knowledge points and evaluate answers.

After each review, let the user rate recall as:

1. Completely forgotten
2. Difficult to recall
3. Recalled normally
4. Easily mastered

Use the rating to update the reviewed card's memory state and next review time dynamically.

### 5. Intelligent Spaced Repetition

Use forgetting-curve and spaced-repetition principles for personalized scheduling, preferably with an adaptive algorithm such as FSRS. Consider:

- Knowledge point or card difficulty and importance
- The user's historical recall performance and number of past lapses
- Time of the last review
- Current estimated retention
- The user's target retention rate

Each card has an independent review schedule instead of a single fixed interval for all material. Shorten intervals for frequently forgotten cards and gradually extend them for well-mastered cards.

### 6. Automatic Daily Review Plan

Generate daily review tasks from card memory states:

- Select cards due today automatically, prioritizing overdue cards and those likely to be forgotten soon.
- Let users set a maximum daily review count and study time, as well as a daily number of new items.
- Handle unfinished reviews automatically.
- Allow an examination date to be specified and adjust the plan appropriately.
- Provide daily review reminders.
- Support ad hoc reviews and custom focused review sessions.
- Forecast future daily review workload to help prevent excessive accumulation.

### 7. Open AI Interfaces

Provide a standardized REST API and an MCP server so external AI tools can access the knowledge base and perform knowledge management operations. Expose capabilities to:

- Query the directory structure and create or modify directories.
- Create knowledge points individually or in bulk.
- Search and update existing knowledge points.
- Detect duplicate or similar knowledge points.
- Query knowledge point mastery.
- Retrieve daily review tasks and submit review results.

For example, while studying probability, a user might tell an AI: “Organize the definition, expected value, and variance of the hypergeometric distribution into a knowledge point and save it under Mathematics / Probability Theory / Probability Distributions.” The AI should organize the content, match the directory, save the knowledge point, and preserve correct mathematical notation through the open interfaces.

Support authentication, authorization, input validation, and operation logging to prevent external tools from modifying or deleting knowledge without authorization.

### 8. Learning Statistics and Visualization

Provide a dashboard showing:

- Total knowledge points; reviews due and completed today
- Mastery and estimated retention rates
- Daily study time and historical review trends
- Mastery by directory and knowledge points that are easily forgotten
- Forecast daily review workload
- Personal forgetting curves for knowledge points

Use these views to help users identify weak areas and focus their reviews.

### 9. Data Management

- Persist the knowledge base.
- Support full backup and restoration.
- Import and export common formats such as Markdown and JSON.
- Export knowledge content and historical review records.
- Manage knowledge content separately from review state.
- Avoid dependence on a particular AI model or provider.

## Product Design Principles

- Keep the interface simple and minimize effort when recording knowledge and reviewing.
- Treat knowledge points as units of learning and use directories to organize a complete knowledge system; use independently scheduled cards for recall.
- Make active recall central to the experience.
- Use adaptive spaced repetition to support long-term memory.
- Enable deep AI integration while keeping core knowledge management and review usable without an AI service.
- Keep the system modular and extensible, leaving room for mobile clients, multi-device synchronization, and additional AI tools.

## Suggested Review Interface

**Mathematics / Probability Theory / Probability Distributions**  
Today's review: **12 / 35**

### Hypergeometric Distribution

Given $X \sim H(N, M, n)$, recall its expected value and variance.

## Suggested Core Architecture

1. **REST API / MCP server:** A unified open interface with authentication.
2. **Core business layer:** Knowledge and directory management, review cards, active recall, scheduling, daily plans, and statistics.
3. **Persistent data layer:** Knowledge base, card memory states, review records, and user settings.

The product combines ideas from Anki, Obsidian, MCP, and an AI tutor.

## Intended Outcome

Bring together a knowledge base, memory cards, intelligent review plans, learning statistics, and open AI interfaces in one learning system:

**Learn → AI-assisted organization → Knowledge storage → Active recall → Intelligent review → Long-term memory**

Help knowledge accumulate over time instead of gradually being forgotten.
